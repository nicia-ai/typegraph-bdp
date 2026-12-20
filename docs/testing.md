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
that opens one scope holding a sample resource. A case runs wherever the implementation's profile in
`conformance/implementations.json` meets the case's requirements. It branches only on what that profile advertises. One
case compares each scope's served capabilities with its profile, so a profile cannot drift from the implementation. A
new backend needs a harness and a profile, and the gate then derives its ledger outcomes. An observable wire behavior
belongs in a case, so it runs on every implementation; the HTTP tests outside the suite keep only what needs a stubbed
store or a live listener, such as the context a write hands the store, injected faults, authorization, CORS, and
streamed body limits.

The Durable Object harness runs the control plane on a local workerd through Wrangler's test harness and creates a
bearer-token store through it for each scope. Each Worker test runs its repository config unchanged from an empty
directory, so a developer's `.dev.vars` or `.env` never reaches it. `test/unit/worker.test.ts` drives the standalone
Worker: bearer and unauthenticated access, the served OpenAPI bytes, each refused setting, and replay, retirement,
pinned reads and change log resumption after its object is evicted. `test/unit/control-plane.test.ts` drives store
creation in both modes and isolation, refused and invalid creation requests, unknown stores, and deletion.
The storage, trace and race tests call the store port directly, which cannot cross into workerd, so the gate records
the clauses only they witness as gaps on the Durable Object.

Storage, lifecycle, pagination, and commit-race traces run once per engine. SQLite and PGlite always run.
Set `BDP_TEST_POSTGRES_URL` to a role that can create databases to add PostgreSQL; each test scope gets its own
database. Engines whose stores open slowly run a fifth of each trace property budget. Commit races need two
connections to one scope, so they run on SQLite and PostgreSQL. PGlite's profile records that it admits one store per
data directory, and the gate marks the clauses those races witness as partial on PGlite.

Use `pnpm fix` for formatting and safe lint fixes. Increase property-test runs with `PROPERTY_RUNS_SCALE=10 pnpm test`.
When changing the modeled implementation, review the model and trace coverage before refreshing `pnpm spec:lock`.
[Resource lifecycle bounds](./state-machines.md)

The lifecycle model checks pinned reads after updates and retirement. The pagination model checks `enumerate` and
`revisions` continuations, held at the cut and selection of their first page across writes and bound to their read, and
change log reads after an ordinal, against real HTTP responses, with enumerations filtered both through the `is-type`
index and row by row. Stubbed-store tests check how the handler batches a long change log read through its first head
and cuts the body off when a later batch fails. The commit-race model checks two
connections competing on one revision guard or create key, including rollback, restart, and retry after
a lost reply. The data directory lock model checks two PGlite processes that contend for one data directory, crash
before any step, and reclaim a dead holder's lock, against the real lock driven step by step over a real directory.
The store lifecycle model checks a control-plane store's object through failed reads, opens, and writes and an eviction
before any storage call, against the real transition and shell driven one storage call at a time.
Each model has tests that introduce a fault into its specification and require a counterexample.
The [state machine registry](./state-machines.md) describes the bounds, observations, and negative trace cases.

Each model lives in `test/unit/<name>-conformance.ts`, imported by `tla-conformance.test.ts`, beside a trace driver in
`test/unit/<name>-trace.ts`. `describeModelChecks` in `test/unit/tla-model.ts` gives every model the same checks: the
exact distinct state count, action maps whose operations cover exactly the actions of `Next`, and one mutant per
entry that the named invariant or property must reject, its kind read from the `.cfg`. A model declares its action
maps, each typed against the API or port it covers, and its mutants. Its traces assert
`expect(model.match(trace)).toEqual(conforms(trace))`, which prints everystate's diagnosis on a mismatch. A pass that
carries notes also fails, since a note can report a violation in only some of the behaviours the trace matches; log
the variables that settle it. A new model
also needs its sources in `SPEC_SOURCES` in `test/unit/spec-lock.ts`, its `.tla` in `pnpm spec`, and an entry in the
registry. `test/unit/storage.test.ts` keeps only the store behavior the traces leave out: identity order, page
windows, intrinsic descriptors across reopen, signed cursor binding, concurrent opens, and patches.

The package and loopback smoke use the built output. The read probe and write/read/restart commands are in the
[README](../README.md). The pin gate checks the source, projections, and named test references. The test suite runs those
checks, and the separately runnable probes exercise the packaged provider over HTTP. Live Nicia verification requires an
authorized disposable Brain and read key. [Upstream findings and evidence](./upstream-feedback.md)
