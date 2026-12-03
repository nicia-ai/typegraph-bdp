# Beads Protocol on TypeGraph

An independent TypeScript implementation of the Beads Protocol (BDP) Core v0.2.3 draft, pinned to
[`38eedfb4`](https://github.com/gastownhall/bdp/tree/38eedfb480ca6268894c121dc9281f521091e6f8).
It serves a single HTTP scope per process.

| Mode | Scope | Operations |
| --- | --- | --- |
| `sqlite`, `pglite`, `postgres` | Durable, versioned, permanent IDs | Current and pinned reads, filtered list, revision history, paged changefeed, create with replay keys, guarded put/patch/delete, and delete dry runs |
| `nicia` | Unversioned, reusable IDs | Current point reads with a Nicia Brain receipt on each read |
| Graph scope (package only) | Unversioned, reusable IDs | Point reads and filtered list over an existing TypeGraph graph, with its kinds published as BDP `TypeDef`s |

The three versioned modes run the same TypeGraph scope on different engines: a SQLite file, an embedded PGlite
data directory, or a PostgreSQL server you already run.

## Can I use the Beads CLI (`bd`)?

Stock `bd` cannot use this provider as its backend yet. As of December 2, 2026, the released `bd` v1.3.4 reports
`unknown command "connect"`. Upstream `main` has `bd connect`, but its client uses the `bd serve` API under `/v0`.
Upstream tracks BDP client support separately. For local use today, send BDP HTTP requests as shown below.
[Beads v1.3.4](https://github.com/gastownhall/beads/releases/tag/v1.3.4) ·
[Upstream BDP integration status](https://github.com/gastownhall/beads/blob/c9d5848a9f844883f269ec59442bb95a0fdc5311/engdocs/design/bdp.md)

## Run the SQLite provider locally

Use Node 24 and pnpm 12.8.0. Run these commands from the checkout. Use the same Node major version for installation
and startup because SQLite uses the native `better-sqlite3` addon.

```bash
pnpm install --frozen-lockfile
pnpm build
export BDP_BASE_URL=http://127.0.0.1:8787/
export BDP_SQLITE_PATH="$PWD/provider.db"
pnpm start sqlite
```

In a second terminal in the checkout, create an issue and read it back. A successful create returns `201` with
`Location`, `ETag`, and `BDP-Transaction` headers. The read returns `200`, the title `First issue`, and the same `ETag`.

```bash
base=http://127.0.0.1:8787/
curl --fail-with-body -i "${base}-/create" \
  --json '{"type":"issue","body":{"title":"First issue"},"requestedId":{"kind":"exact","value":"demo-1"}}'
curl --fail-with-body -i "${base}demo-1"
```

To check persistence, stop the server with Ctrl-C and rerun `pnpm start sqlite` in the first terminal. Keep the same
scope URL and database path. Back in the second terminal, read the saved issue and run the HTTP probe against it.

```bash
curl --fail-with-body -i "${base}demo-1"
node scripts/probe-bdp-core.mjs "$base" demo-1
```

Creating `demo-1` a second time returns `409 identity-taken` because the example requests that exact ID.

## Verify the implementation

```bash
pnpm check
pnpm spec
```

`pnpm check` builds the package, checks types, lint, formatting, unused dependencies and the pinned BDP artifacts,
and runs the test suite. `pnpm spec` runs the standalone model checks for resource lifecycle, pagination, and racing
commits. [Verification details](./docs/testing.md)

## Run the Nicia gateway

Set `BDP_BASE_URL`, `BDP_TOKEN`, `NICIA_API_ORIGIN`, `NICIA_BRAIN`, `NICIA_BRAIN_ID`, and `NICIA_BRAIN_KEY` in the
environment, then run `pnpm start nicia`. `NICIA_BRAIN` is the Brain handle and `NICIA_BRAIN_ID` is its opaque ID.
The launcher verifies that the configured Brain key can reach that ID before it accepts requests. Use a Brain key with
the `read` capability. [Nicia record and receipt contract](./docs/nicia-integration.md)

## Listener settings

| Setting | Value |
| --- | --- |
| `BDP_BASE_URL` | Required public HTTP(S) scope URL, including any path prefix. It supplies discovery and resource URLs. |
| `BDP_HOST` | Listener IP address or `localhost`. Default `127.0.0.1`. |
| `BDP_PORT` | Listener TCP port. Default `8787`. |
| `BDP_TOKEN` | Inbound bearer token for all routes. Required for Nicia and non-loopback binds. For the read probe, use the same value as `BDP_PROBE_TOKEN`. |
| `BDP_SQLITE_PATH` | Required SQLite file path in `sqlite` mode. Keep it paired with the scope URL across restarts. |
| `BDP_PGLITE_DIR` | Required PGlite data directory in `pglite` mode. One process can open it at a time. |
| `BDP_POSTGRES_URL` | Required `postgres://` connection URL in `postgres` mode. Install `pg` alongside the package. |

The listener speaks HTTP. If a reverse proxy terminates TLS, set `BDP_BASE_URL` to the external HTTPS scope and keep
its path prefix when forwarding requests. `SIGINT` and `SIGTERM` stop the listener and drain active requests before
closing the store.

## Use the package

The ESM root exports `createBdpHandler`, `createNodeServer`, the `BdpStore` port, and the BDP schemas and types.
Import `createSqliteStore` from `@nicia-ai/typegraph-bdp/sqlite`, `createPgliteStore` from
`@nicia-ai/typegraph-bdp/pglite`, `createPostgresStore` from `@nicia-ai/typegraph-bdp/postgres`, or
`createNiciaRecordService` from `@nicia-ai/typegraph-bdp/nicia`. `createPostgresStore` takes either a
`connectionString`, whose pool the store closes, or a `pg` `Pool` that the caller owns and closes after the store.
`createGraphScope` from `@nicia-ai/typegraph-bdp/graph-scope` serves an existing TypeGraph store read-only. Each node
is a resource `{type}/{id}` and each edge a relationship resource whose body carries `source` and `target`
references. The resource `types` is a `PackageDef` whose elements are `TypeDef`s lowered from the kinds' Zod schemas,
and each type definition is also served at `types/{type}`. A type is its kind's name in kebab case, so `IssueComment`
becomes `issue-comment`. Pass the scope to `createBdpHandler` with `revisionModel: "unversioned"` and
`idModel: "reusable"`. It reads through the store's `query()` API, so a list page is not a snapshot: a write between
pages can appear in, or be absent from, the remaining pages.
The packed package installs the `typegraph-bdp` binary with the same argument and environment contract as
`pnpm start`. Run `typegraph-bdp --help` to see its usage.

- [Architecture](./docs/architecture.md)
- [State machines and formal models](./docs/state-machines.md)
- [Pin and test evidence](./docs/upstream-feedback.md)
