# Verification

Run `pnpm check` on Node 24 with pnpm 12.8.0. CI runs the same command after a frozen install, with a PostgreSQL 17
service and `BDP_TEST_POSTGRES_URL` set so every engine runs.

| Gate | Coverage |
| --- | --- |
| `pnpm build` and `pnpm typecheck` | Clean ESM and declaration build, strict source and test typing |
| `pnpm lint` and `test/unit/eslint-guardrails.test.ts` | Type-aware lint and tests exercising the AST and layer restrictions |
| `pnpm lint:docs`, `pnpm format:check`, `pnpm deadcode` | Markdown, formatting, and file, export, and dependency reachability |
| `pnpm check:bdp` | Vendored bytes, the package bundle against its manifest and sources, the requirement ledger, each implementation's derived outcomes, and collection of linked test evidence |
| `pnpm test` | The shared HTTP conformance suite on every implementation, architectural boundaries, parsing properties, real SQLite and PGlite storage, and Nicia response fixtures |
| `pnpm spec` and `test/unit/tla-conformance.test.ts` | Exhaustive model checking within configured bounds, invariant and temporal mutations, API and port action mappings, AST source lock, a projected phase graph, and actual storage traces on each engine, checked against every invariant and action property |

The shared conformance suite in `test/unit/conformance.test.ts` drives each implementation over HTTP through a harness
that opens one scope holding a sample resource, created by a Core Call wherever the scope offers one. The cases live in
`test/unit/conformance-cases.ts`, `conformance-call-cases.ts` and `conformance-request-cases.ts`,
keyed by their evidence IDs. A case runs wherever the implementation's profile in
`conformance/implementations.json` meets the requirements its registry entry names: scope traits
(`scope.revisionModel=versioned`), intrinsics or their features (`intrinsic:changes.sse`) and listed operations
(`operation:core/create`). Cases branch only on the profile. Two cases compare each scope's served capabilities and
operation index with its profile, so a profile cannot drift from the implementation. A new backend needs a harness and a
profile, and the gate then derives its ledger outcomes. An observable wire behavior belongs in a case, so it runs on
every implementation; `test/unit/http.test.ts` and the HTTP tests beside it keep what needs one store's fixture, an
injected fault, a stubbed change log or a live listener.

The Durable Object harness runs the control plane on a local workerd through Wrangler's test harness and creates a
bearer-token store through it for each scope. Each Worker test runs its repository config unchanged from an empty
directory, so a developer's `.dev.vars` or `.env` never reaches it. `test/unit/worker.test.ts` drives the standalone
Worker: bearer and unauthenticated access, the anonymous descriptor, each refused setting, and keyed Call replay,
retirement, pinned reads and change log resumption after its object is evicted. Miniflare's dispatcher adds
`Accept: */*` to every request, and workerd leaves out a header whose value is empty. The Durable Object profile records
both limits, and the two cases that depend on them do not run there. `test/unit/control-plane.test.ts` drives store
creation in both modes and isolation, refused and invalid creation requests, unknown stores, and deletion.
The storage, trace and race tests call the store port directly, which cannot cross into workerd, so the gate records
the clauses only they witness as gaps on the Durable Object.

Storage, lifecycle, pagination, import and commit-race traces run once per engine. SQLite and PGlite always run.
Set `BDP_TEST_POSTGRES_URL` to a role that can create databases to add PostgreSQL; each test scope gets its own
database. Engines whose stores open slowly run a fifth of each trace property budget. Commit races need two
connections to one scope, so they run on SQLite and PostgreSQL. PGlite's profile records that it admits one store per
data directory, and the gate marks the clauses those races witness as partial on PGlite.

Use `pnpm fix` for formatting and safe lint fixes. Increase property-test runs with `PROPERTY_RUNS_SCALE=10 pnpm test`.
When changing the modeled implementation, review the model and trace coverage before refreshing `pnpm spec:lock`.
[Resource lifecycle bounds](./state-machines.md)

The lifecycle model checks every Core write as a Call, with replay keys, guards, imports and pinned reads after
updates and retirement. The paged-read model checks revisions and export continuations, held at the cut of their first
window across writes and bound to their read, Lists read a page at a time, and change log reads after an ordinal,
against real HTTP responses. The segmented import model checks an upload through retries, faults, restarts and expiry. Stubbed-store
tests check how the handler batches a long change log read through its first head and cuts the body off when a later
batch fails. `test/unit/graph-scope-writes.test.ts` runs a writable graph scope on SQLite and PGlite, with two
connections racing on SQLite. No TLA+ model covers it. The racing-Call model checks two connections competing on one
create key, two conflicting requests under one key, or one revision guard, including rollback, restart, and retry
after a lost reply. The data directory lock model checks two PGlite processes that contend for one data directory,
crash before any step, and reclaim a dead holder's lock, against the real lock driven step by step over a real
directory. The store lifecycle model checks a control-plane store's object through failed reads, opens, and writes and
an eviction before any storage call, against the real transition and shell driven one storage call at a time. Each
model has tests that introduce a fault into its specification and require a counterexample. The [state machine
registry](./state-machines.md) describes the bounds, observations, and negative trace cases.

Each model lives in `test/unit/<name>-conformance.ts`, imported by `tla-conformance.test.ts`, beside a trace driver in
`test/unit/<name>-trace.ts`. `describeModelChecks` in `test/unit/tla-model.ts` gives every model the same checks: the
exact distinct state count, action maps whose operations cover exactly the actions of `Next`, and one mutant per
entry that the named invariant or property must reject, its kind read from the `.cfg`. A model declares its action
maps, each typed against the API or port it covers, and its mutants. Its traces assert
`expect(model.match(trace)).toEqual(conforms(trace))`, which prints everystate's diagnosis on a mismatch. A pass that
carries notes also fails, since a note can report a violation in only some of the behaviours the trace matches; log
the variables that settle it. A new model
also needs its sources in `SPEC_SOURCES` in `test/unit/spec-lock.ts`, its `.tla` in `pnpm spec`, and an entry in the
registry. `test/unit/storage.test.ts` keeps only the store behavior the traces leave out: UTF-8 byte order across windows,
installed descriptors across upgrade and reopen, refusal of an altered package authority, signed cursor binding, key
expiry and sweeping, rollback, concurrent opens, followers, and releasing the backend once. Domain and engine suites
cover package installation, lowering and values, edits, the query language, Markdown, Core writes and import. Each
built-in package has `test/unit/<name>-operations.test.ts`, which runs its operations on every storage engine through
`package-calls.ts`, with a named actor and a clock the test moves.

The read probe and the create/read/restart commands are in the [README](../README.md). The probe writes nothing, so it
can run against any deployment. The pin gate checks the source, projections, and named test references. Live Nicia
verification requires an
authorized disposable Brain and read key. [Upstream findings and evidence](./upstream-feedback.md)
