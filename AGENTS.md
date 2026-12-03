# Engineering & Agent Contract

Read `README.md`, `docs/architecture.md`, `docs/state-machines.md`, and `docs/testing.md` before making structural
changes. Keep `CLAUDE.md` as a one-line `@AGENTS.md` pointer so this file stays the single source of truth.

## 1. Mandatory Verification Gate

Every change must pass the full deterministic check before being considered complete:

```bash
pnpm check
```

`pnpm check` runs `build`, `typecheck`, `lint`, `lint:docs`, `format:check`, `deadcode` (`knip`), `check:bdp`,
and `test`. The test suite covers Vitest unit tests, state-machine checks, `fast-check` properties, architectural
boundaries, ESLint guardrails, and `everystate` TLA+ model checking, trace conformance, and `spec-lock` verification.
`check:bdp` verifies the pin, obligation ledger, and generated projections.

- Use `pnpm fix` to auto-format and apply safe lint/markdown fixes before re-running `pnpm check`.
- Keep TypeScript pinned to `~6.0.x` until `typescript-eslint` supports TypeScript 7.
- Never claim a check passed if it was not executed; report unrun checks honestly.

## 2. Architecture & File Discipline

- **Strict layer boundaries**:
  - `src/contracts.ts`: Shared Zod v4 vocabulary, `LIMITS`, branded primitives, closed `as const` unions.
  - `src/graph.ts`: The persisted TypeGraph graph definition. It names no storage engine; engine-specific code lives in
    a backend module such as `src/adapters/typegraph/sqlite.ts`.
  - `src/domain/`: Pure, synchronous business logic and state transitions. Zero I/O, zero `node:*`, zero `fetch()`,
    zero `process.env`, zero adapter imports (enforced by ESLint and `test/unit/boundaries.test.ts`).
  - `src/adapters/`: One external system or storage port per adapter. Adapters never import sibling adapters.
  - `src/parsing.ts`: Single owner of `JSON.parse` across the entire repo.
- **File size ceiling**: Keep every source file at or below 500 code lines (enforced by ESLint `max-lines`).
- **Determinism**: Never call `localeCompare`, `toLocale*`, or `Intl` in core logic (enforced by ESLint). Use
  `compareCodePoints` from `src/domain/compare.ts` and `toSorted()` for host-independent ordering.
- **No classes (except `*Error` subclasses)**: Use factory functions returning `Readonly<...>` objects. Named exports
  only — no default exports.

## 3. Type System & Trust Boundaries

- **Zod v4 schemas first**: Define schemas with `z.strictObject(...).readonly()` and `.readonly()` arrays, then derive
  types with `z.infer<typeof schema>`. Closed sets use `as const` tuples + `z.enum(...)` (no TypeScript `enum`).
- **Validate every trust boundary**: HTTP inputs/responses, env vars, files, SQLite/DB rows, queue payloads, and every
  `JSON.parse` must pass through `parseJson` / `parseJsonWith` and a Zod schema.
- **Branded primitives**: Domain IDs and validated formats (`ItemId`, `SessionId`, `IsoTimestamp`) are `.brand<...>()`
  types created exclusively by parsing.
- **Make invalid states unrepresentable**: Use discriminated unions so phase-specific fields exist only on the variants
  that own them. Prefer `undefined` over `null` internally (convert `null` at SQL/JSON boundaries).
- **Zero silent escapes**: `as` type assertions (other than `as const`), `!` non-null assertions (use
  `requireDefined`), `any`, `@ts-ignore`, `@ts-expect-error`, `interface` (use `type`), and loose boolean coercion are
  all ESLint errors.
- **Signatures & exhaustiveness**:
  - Explicit return types on all exported functions.
  - Exhaustive `switch` statements over unions ending in `assertNever(value)`.
  - Use an options object when a function takes 2+ same-type arguments or any boolean; replace boolean mode flags with
    a literal union or two named functions.

## 4. Explicit State Machines (No Implicit State Machines)

Spot and eliminate implicit state machines immediately. Red flags:

- Two or more booleans or nullable fields that must stay in sync (`isLoading && !error && data !== undefined`).
- A phase stored in one field and re-inferred from sibling fields elsewhere.
- Handlers mutating multiple fields sequentially where a throw leaves a half-transitioned state.

Follow the progressive ladder:

1. **Simple 2-state toggle or single guard**: Plain local conditional (do not over-engineer).
2. **Lifecycle with >2 states and ordering rules (default)**:
   - One discriminated union on `status` or `phase` (`Readonly<{ ... }>`).
   - Closed `as const` tuples for statuses, events, and refusal codes.
   - One pure transition function in `src/domain/` returning `Result<NextState, Refusal>` — never mutates input and
     never throws on illegal transitions.
   - Side effects execute in an imperative shell strictly from the transition's returned value.
   - Exhaustive `state x event` matrix test verifying purity, schema validity, and 100% refusal-code coverage.
3. **Concurrent, multi-step, or crash-recoverable protocols**: Add a formal TLA+ spec under `specs/*.tla` checked by
   `everystate` (see Section 5).

Register every state machine in `docs/state-machines.md` and keep that table in sync with code.

## 5. Formal Verification (`everystate` TLA+) & Property Testing (`fast-check`)

- **TLA+ with `everystate`**: Model concurrent or crash-recoverable protocols (queues, locks, leases, multi-step
  workflows) in `specs/<Name>.tla` + `specs/<Name>.cfg`. Every modeled protocol must have all five layers in
  `test/unit/tla-conformance.test.ts`:
  1. Exhaustive `check()` model checking inside `pnpm test` (asserting `status === "ok"` and `queue === 0`).
  2. Spec mutation tests proving every safety invariant and temporal action property catches a real bug.
  3. Compile-time `Readonly<Record<keyof ApiOrPort, ReadonlyArray<string>>>` exhaustiveness guards over public APIs and
     storage/I/O port interfaces, verifying every named action is defined in the `.tla` module.
  4. Non-trivia TypeScript AST leaf-token lock (`specs/spec-lock.json`, computed via `ts.createSourceFile` with
     `compareCodePoints` ordering); after reviewing spec + tests for a protocol edit, refresh it with `pnpm spec:lock`.
  5. Real-code trace conformance (`conform()` at `hidden: 0`) over scripted happy paths, injected faults across every
     protocol phase, and `fast-check` randomized command sequences, plus a negative mismatch test.
- **Property tests (`fast-check`)**: Turn every bug fix in pure domain logic, parsers, comparators, or state machines
  into a property test. Scale run counts through `propertyRuns({ ci, local })` in `test/unit/property-budget.ts`.
- **Load-bearing test rule**: Before shipping a test guarding a fix or invariant, temporarily break the guarded code
  once to confirm the test fails for the right reason, then restore it.

## 6. Errors & Contract Discipline

- **Expected branchable failures**: Return `Result<T, E>` (`ok` / `err` from `src/result.ts`).
- **Faults**: Throw an `AppError` subclass (`src/errors.ts`) with an `ErrorKind` and `{ cause }`. Wrap
  calls to an upstream service in `guardUpstream(...)` and local I/O (embedded storage, bundled files, the listener) in
  `guardLocal(...)`. Never throw bare `new Error(...)` in `src/`.
- **One predicate, one owner**: Never duplicate a classification or validity check in two places — extract one exported
  helper (like `isTerminalWorkItem`).
- **An accepted option is applied or refused**: Never silently ignore a caller-supplied option.
- **A changed contract re-audits its consumers**: When changing return shapes, errors, or ordering, inspect every
  caller. Prefer returning the decision directly instead of a flag callers re-derive.
