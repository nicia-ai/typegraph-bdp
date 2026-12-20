# Beads Protocol on TypeGraph

An independent TypeScript implementation of the Beads Protocol (BDP) Core v0.2.3 draft at
[`334454a4`](https://github.com/gastownhall/bdp/tree/334454a4fbece71f7b3c6ec14532acecd91de4b7). It is moving to the
0.2.3 RC7 contract, which replaces that draft: see the [migration plan](./docs/bdp-rc7-migration-plan.md).
It serves a single HTTP scope per process.

| Mode | Scope | Operations |
| --- | --- | --- |
| `sqlite`, `pglite`, `postgres` | Durable, versioned, permanent IDs | Current and pinned reads, filtered enumeration, revision history, a JSON Lines change log, create with replay keys, guarded put/patch/delete, and delete dry runs |
| Cloudflare Worker | Durable, versioned, permanent IDs | The same operations from a SQLite-backed Durable Object; the [control plane](./docs/control-plane.md) hosts any number of them |
| `nicia` | Unversioned, reusable IDs | Current point reads with a Nicia Brain receipt on each read |
| Graph scope (package only) | Unversioned, reusable IDs | Point reads and filtered enumeration over an existing TypeGraph graph, with each kind published as a JSON Schema |

The versioned modes run the same TypeGraph scope on different engines: a SQLite file, an embedded PGlite
data directory, a PostgreSQL server you already run, or a Cloudflare Durable Object.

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

## Run a scope on Cloudflare Workers

`src/worker.ts` serves one versioned BDP scope from one SQLite-backed Durable Object, with nothing else to set up.
`wrangler.jsonc` configures it:

| Setting | Value |
| --- | --- |
| `BDP_SERVICE_URL` | The URL the Worker is served at, which is the scope URL. The placeholder in `wrangler.jsonc` is refused, so set it before deploying |
| `BDP_AUTHENTICATION` | `"bearer-token"` admits requests with `Authorization: Bearer $BDP_TOKEN`; `"unauthenticated"` admits any client |
| `BDP_TOKEN` | Secret bearer token of at least 32 characters, required for `"bearer-token"` and refused for `"unauthenticated"` |

For an unauthenticated scope, set `BDP_AUTHENTICATION` to `"unauthenticated"` and remove the `secrets` block from
`wrangler.jsonc`. Deploy to the account `wrangler` is logged in to:

```bash
pnpm exec wrangler secret put BDP_TOKEN
pnpm deploy:worker
```

Run it locally with the settings in `.dev.vars`; the scope persists under `.wrangler/state` across restarts:

```bash
cp .dev.vars.example .dev.vars
pnpm dev
BDP_TOKEN=$(sed -n 's/^BDP_TOKEN=//p' .dev.vars)
curl --fail-with-body -i -H "Authorization: Bearer $BDP_TOKEN" http://localhost:8787/-/create \
  --json '{"type":"issue","body":{"title":"First issue"},"requestedId":{"kind":"exact","value":"demo-1"}}'
BDP_PROBE_TOKEN=$BDP_TOKEN node scripts/probe-bdp-core.mjs http://localhost:8787/ demo-1
```

The Worker answers a setting it cannot honor with a 500 problem and logs the reason to Workers observability. A scope
whose database cannot open, for example after a release it cannot read, logs the fault and answers a `503`
`temporarily-unavailable` problem with `Retry-After`; each request retries the open, so the scope serves again as soon
as its database opens. Preflights are answered either way. Every reply carries `Cache-Control: no-transform`, because
Cloudflare weakens the ETag of a reply it compresses and BDP requires the ETag to be the quoted revision. Run
`pnpm worker-types` after changing a Wrangler config; `pnpm check` fails while the generated types are stale.

A separate Worker, the [control plane](./docs/control-plane.md), hosts any number of scopes and creates and deletes
them over HTTP. The scope Worker neither needs nor includes it.

## Listener settings

| Setting | Value |
| --- | --- |
| `BDP_BASE_URL` | Required public HTTP(S) scope URL, including any path prefix. It supplies discovery and resource URLs. |
| `BDP_HOST` | Listener IP address or `localhost`. Default `127.0.0.1`. |
| `BDP_PORT` | Listener TCP port. Default `8787`. |
| `BDP_TOKEN` | Inbound bearer token for all routes, at least 32 characters. Required for Nicia and non-loopback binds. For the read probe, use the same value as `BDP_PROBE_TOKEN`. |
| `BDP_SQLITE_PATH` | Required SQLite file path in `sqlite` mode. Keep it paired with the scope URL across restarts. |
| `BDP_PGLITE_DIR` | Required PGlite data directory in `pglite` mode. One process can open it at a time. |
| `BDP_POSTGRES_URL` | Required `postgres://` connection URL in `postgres` mode. Install `pg` alongside the package. |

Each mode reads the listener settings and its own store settings, and refuses another mode's store setting rather
than ignore it.

The listener speaks HTTP. If a reverse proxy terminates TLS, set `BDP_BASE_URL` to the external HTTPS scope and keep
its path prefix when forwarding requests. `SIGINT` and `SIGTERM` stop the listener and drain active requests before
closing the store.

## Request limits

The shared handler applies these limits on every runtime, so a Worker holds them as the Node listener does.

| Limit | Value | Refusal |
| --- | --- | --- |
| Request body | 1 MiB, from `Content-Length` or by counting the bytes as they stream | `413 request-too-large` |
| Request context | 16384 bytes across `BDP-Cause`, `BDP-Provenance`, and `BDP-Metadata` | `413 request-too-large` |
| JSON nesting | 128 arrays or objects, in a body, a JSON parameter, or the representation a patch would produce | `400 validation-failed` for a body, `400 invalid-parameter` for a parameter |
| Resource ID | 256 UTF-16 code units, in a path or a requested ID, including the segment allocated under a prefix | `400 invalid-parameter` |
| Resource type | 256 UTF-16 code units | `400 validation-failed` |

Discovery advertises none of them, because BDP capabilities have no field for them and BDP leaves `413` for a client
to handle when it meets one. The ID and type lengths keep every storage index entry under PostgreSQL's B-tree limit.

## Use the package

The ESM root exports `openBdpHandler`, `createNodeServer`, the `BdpStore` port, and the BDP schemas and types.
Import `createSqliteStore` from `@nicia-ai/typegraph-bdp/sqlite`, `createPgliteStore` from
`@nicia-ai/typegraph-bdp/pglite`, `createPostgresStore` from `@nicia-ai/typegraph-bdp/postgres`, or
`openNiciaRecordService` from `@nicia-ai/typegraph-bdp/nicia`, which verifies the Brain ID before it returns.
`createPostgresStore` takes either a `connectionString`, whose pool the store closes and whose idle-connection faults
it reports, or a `pg` `Pool` that the caller owns, listens on for `error` events, and closes after the store.
`createGraphScope` from `@nicia-ai/typegraph-bdp/graph-scope` serves an existing TypeGraph store read-only. Each node
is a resource `{type}/{id}` and each edge a relationship resource whose body carries `source` and `target`
references. A record whose resource id, or either endpoint's, is not a BDP resource identifier, such as a node with id
`..`, is neither enumerated nor served. The resource `types` is a JSON Schema document whose `$defs` hold each kind's
schema, generated from its Zod schema, and every record names it as its authority, qualified by the scope URL. Each
kind's schema is also served at `types/{type}`. A type is its kind's name in kebab case, so `IssueComment` becomes
`issue-comment`. Give `createGraphScope` the same `baseUrl` as `openBdpHandler`, and open the handler with
`revisionModel: "unversioned"` and `idModel: "reusable"`. It reads through the store's `query()` API, so an
enumeration's pages are not a snapshot: a write between pages can appear in, or be absent from, the remaining ones.
The packed package installs the `typegraph-bdp` binary with the same argument and environment contract as
`pnpm start`. Run `typegraph-bdp --help` to see its usage.

- [Architecture](./docs/architecture.md)
- [State machines and formal models](./docs/state-machines.md)
- [Pin and test evidence](./docs/upstream-feedback.md)
