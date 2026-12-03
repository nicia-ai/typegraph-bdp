# Verification

Run `pnpm check` on Node 24 with pnpm 12.8.0. CI runs the same command after a frozen install, with a PostgreSQL 17
service and `BDP_TEST_POSTGRES_URL` set so every engine runs.

| Gate | Coverage |
| --- | --- |
| `pnpm build` and `pnpm typecheck` | Clean ESM and declaration build, strict source and test typing |
| `pnpm lint` and `test/unit/eslint-guardrails.test.ts` | Type-aware lint and tests exercising the AST and layer restrictions |
| `pnpm lint:docs`, `pnpm format:check`, `pnpm deadcode` | Markdown, formatting, and file, export, and dependency reachability |
| `pnpm check:bdp` | Vendored bytes, normative clause ledger, formal/OpenAPI/JSON Schema projections, each implementation's derived outcomes, and collection of linked test evidence |
| `pnpm test` | The shared HTTP conformance suite on every implementation, architectural boundaries, parsing properties, real SQLite and PGlite storage, and Nicia response fixtures |
| `pnpm spec` and `test/unit/tla-conformance.test.ts` | Exhaustive model checking within configured bounds, invariant and temporal mutations, API and port action mappings, AST source lock, and actual storage traces on each engine |

The shared conformance suite in `test/unit/conformance.test.ts` drives each implementation over HTTP through a harness
that opens one scope holding a sample resource. A case runs wherever the implementation's profile in
`conformance/implementations.json` meets the case's requirements. It branches only on what that profile advertises. One
case compares each scope's served capabilities with its profile, so a profile cannot drift from the implementation. A
new backend needs a harness and a profile, and the gate then derives its ledger outcomes.

Storage, lifecycle, pagination, and commit-race traces run once per engine. SQLite and PGlite always run.
Set `BDP_TEST_POSTGRES_URL` to a role that can create databases to add PostgreSQL; each test scope gets its own
database. Engines whose stores open slowly run a fifth of each trace property budget. Commit races need two
connections to one scope, so they run on SQLite and PostgreSQL. PGlite's profile records that it admits one store per
data directory, and the gate marks the clauses those races witness as partial on PGlite.

Use `pnpm fix` for formatting and safe lint fixes. Increase property-test runs with `PROPERTY_RUNS_SCALE=10 pnpm test`.
When changing the modeled implementation, review the model and trace coverage before refreshing `pnpm spec:lock`.
[Resource lifecycle bounds](./state-machines.md)

The lifecycle model checks pinned reads after updates and retirement. The pagination model checks stable list and
history snapshots and resumable changefeed heads against real HTTP responses. The commit-race model checks two
connections competing on one revision guard or create key, including rollback, restart, and retry after
a lost reply. Each model has tests that introduce a fault into its specification and require a counterexample.
The [state machine registry](./state-machines.md) describes the bounds, observations, and negative trace cases.

The package and loopback smoke use the built output. The read probe and write/read/restart commands are in the
[README](../README.md). The pin gate checks the source, projections, and named test references. The test suite runs those
checks, and the separately runnable probes exercise the packaged provider over HTTP. Live Nicia verification requires an
authorized disposable Brain and read key. [Upstream findings and evidence](./upstream-feedback.md)
