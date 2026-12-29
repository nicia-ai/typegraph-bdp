# Beads Protocol on TypeGraph

An independent TypeScript implementation of the Beads Protocol (BDP) `0.2.3-rc.8.1.2`, pinned at
[`d69a6d4e`](https://github.com/gastownhall/bdp/tree/d69a6d4e0e889c91dc8ab1833f101620b5d81f65) (profile
`rc7-model-experiment`). It serves a single HTTP scope per process.

| Mode | Scope | Offers |
| --- | --- | --- |
| `sqlite`, `pglite`, `postgres` | Durable, versioned, permanent IDs | Show, List, revisions, the change log as JSON Lines or SSE, the type and operation indexes, export, import whole or in segments, and Calls to Core (create, update, delete, list, show, export, import) and Stdlib (query, search, graph, count, groupCount); the Annotation, Issue and Memory packages; and any host package's types and operations |
| Cloudflare Worker | Durable, versioned, permanent IDs | The same, from a SQLite-backed Durable Object; the [control plane](./docs/control-plane.md) hosts any number of them |
| `nicia` | Unversioned, reusable IDs | Show and List of a Brain's records, each read with a Nicia Brain receipt; Core create, update and delete where the Brain's policy admits the write; and proposals for the writes it wants reviewed |
| Graph scope (package only) | Unversioned, reusable IDs | Your own TypeGraph graph, read-only or writable: each node and edge kind is a bead type, with Core and Stdlib operations, export, import and your own packages |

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

In a second terminal in the checkout, create a note with a Core create Call and read it back. The Call answers `200`
with a JSON Reply whose outcome holds the new resource and whose `transaction` names the commit. The first read
returns Markdown, the default for any reader that does not ask for something else; the second asks for the note's JSON
representation.

```bash
base=http://127.0.0.1:8787/
curl --fail-with-body "${base}sys/packages/core/create/-/call" \
  --json '{"arguments":{"type":"note","body":{"title":"First note"},"requestedId":{"kind":"exact","value":"demo-1"}}}'
curl --fail-with-body "${base}demo-1"
curl --fail-with-body "${base}demo-1?bdp-format=json"
```

To check persistence, stop the server with Ctrl-C and rerun `pnpm start sqlite` in the first terminal. Keep the same
scope URL and database path. Back in the second terminal, read the saved note and run the read-only probe against it.

```bash
curl --fail-with-body "${base}demo-1"
node scripts/probe-bdp-core.mjs "$base" demo-1
```

A browser or a script that can't set `Accept` can name the format in the URL instead. List takes `type` and
`body.{field}` predicates, and any list, index or sequence a safe Call returns can be read a page at a time. Each page
is a document whose `next` is the URL of the page after it. An operation that is safe and takes only simple arguments
can be called with a `GET` too.

```bash
curl --fail-with-body "${base}demo-1?bdp-format=json"
curl --fail-with-body "${base}-/list?type=note&body.title=First%20note&bdp-page-size=20&bdp-format=page"
curl --fail-with-body "${base}sys/packages/core/list/-/call?limit=5"
```

Creating `demo-1` a second time answers `409` with a Reply whose outcome is the `identity-taken` fault, because the
example requests that exact ID.

## Verify the implementation

```bash
pnpm check
pnpm spec
```

`pnpm check` builds the package, checks types, lint, formatting, unused dependencies, the pinned BDP artifacts and
their obligation ledger, and runs the test suite. `pnpm spec` runs the standalone model checks for the resource
lifecycle, paged reads, racing Calls, the PGlite data directory lock, the Nicia gateway's reply log and the
control-plane store, and a segmented import. [Verification details](./docs/testing.md)

## Run the Nicia gateway

Set `BDP_BASE_URL`, `BDP_TOKEN`, `NICIA_API_ORIGIN`, `NICIA_BRAIN`, `NICIA_BRAIN_ID`, and `NICIA_BRAIN_KEY` in the
environment, then run `pnpm start nicia`. `NICIA_BRAIN` is the Brain handle and `NICIA_BRAIN_ID` is its opaque ID.
The launcher verifies that the configured Brain key can reach that ID before it accepts requests. Use a Brain key with
the `read` capability, `write` to change records, and `review` to see and decide proposals. Set `NICIA_REPLY_LOG` to a
SQLite file path to accept idempotency keys. [How a Brain maps to BDP](./docs/nicia-integration.md)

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
curl --fail-with-body -H "Authorization: Bearer $BDP_TOKEN" \
  http://localhost:8787/sys/packages/core/create/-/call \
  --json '{"arguments":{"type":"note","body":{"title":"First note"},"requestedId":{"kind":"exact","value":"demo-1"}}}'
BDP_PROBE_TOKEN=$BDP_TOKEN node scripts/probe-bdp-core.mjs http://localhost:8787/ demo-1
```

The Worker answers a setting it cannot honor with a 500 problem and logs the reason to Workers observability. A scope
whose database cannot open, for example after a release it cannot read, logs the fault and answers a `503`
`temporarily-unavailable` problem with `Retry-After`; each request retries the open, so the scope serves again as soon
as its database opens. Preflights are answered either way. Every reply carries `Cache-Control: no-transform`, because
Cloudflare weakens the ETag of a reply it compresses, and a weak ETag cannot validate a representation byte for byte. Run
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
| Call request body | 1 MiB, from `Content-Length` or by counting the bytes as they stream | `413 request-too-large` |
| Import body | 32 MiB and 100,000 records a request, counted the same way | `413 request-too-large` |
| Segmented import, and a data-only file | 128 MiB in all. Each segment's URL lasts 24 hours | `422 limit-exceeded`, `410 cursor-expired` |
| Stored resource | 1.9 MB as stored, with its JSON escaped, in a TypeGraph store | A `limit-exceeded` fault |
| JSON nesting | 128 arrays or objects, in a body, a JSON parameter, or the value an edit would produce | `400` |
| Resource ID | 256 UTF-16 code units, in a path or a requested ID, including the segment allocated under a prefix | `400 invalid-parameter` |
| Resource type | 256 UTF-16 code units | `400 validation-failed` |
| Revisions window | 200 revisions | Clamped to 200 |
| Page | 200 items | Clamped to 200 |
| Call result | 1000 resources or hits as a `limit`; graph walks to depth 32 | `400 invalid-parameter` |
| Whole Stdlib or package result | 1000 resources or hits, when no `limit` is given | A `limit-exceeded` fault |

List and Core `list` return every match when no `limit` is given. The ID and type lengths keep every storage index
entry under PostgreSQL's B-tree limit.

## Built-in packages

Every versioned scope installs three domain packages beside Set 1. Call an operation at
`sys/packages/{package}/{operation}/-/call`; `/-/operations` lists each with its signature.

| Package | Bead types | Operations |
| --- | --- | --- |
| `annotation` | Labels and comments on any resource | Add, remove, rename and propagate labels; add and list comments |
| `issue` | Tasks, bugs, epics, milestones and other issues, with typed dependencies | Ready and blocked work, claims, closing, deferral, and the dependency graph |
| `memory` | Memories, policies and other constraints | Remember, recall, search and forget; supersession, references, requirements and governance |

An operation acts as the `id` of the first principal in the request's `provenance`, which the service records but
cannot verify. A
claim needs one, and lasts 30 minutes unless renewed with `issue/heartbeatIssue`. A plain Core edit follows the same
rules as the operations: one that closes a blocked issue is refused. Deleting a resource that has labels or comments
retires them too, and needs `cascade: true`; `dryRun: true` lists them first.

## Use the package

The ESM root exports `createBdpHandler`, `createNodeServer`, the `BdpStore` port, the BDP schemas and types, and what a
host package needs: `HostPackage`, `Implementation`, `OperationContext`, `succeed` and `faulted`. Import
`createSqliteStore` from `@nicia-ai/typegraph-bdp/sqlite`, `createPgliteStore` from `@nicia-ai/typegraph-bdp/pglite`,
`createPostgresStore` from `@nicia-ai/typegraph-bdp/postgres`, or `openNiciaStore` from `@nicia-ai/typegraph-bdp/nicia`,
which verifies the Brain ID before it returns. Each TypeGraph store takes `packages`, host packages whose types and
operations it installs beside Set 1 and the built-in Annotation, Issue
and Memory packages. `createPostgresStore` takes either a `connectionString`, whose pool the store
closes and whose idle-connection faults it reports, or a `pg` `Pool` that the caller owns, listens on for `error`
events, and closes after the store.

### Expose your own TypeGraph graph

`createGraphScope` from `@nicia-ai/typegraph-bdp/graph-scope` serves a TypeGraph graph you already have as a BDP scope,
over the records your application reads and writes:

```ts
import { createBdpHandler } from "@nicia-ai/typegraph-bdp";
import { createGraphScope } from "@nicia-ai/typegraph-bdp/graph-scope";

const scope = createGraphScope({
  store, // any TypeGraph store
  package: { name: "crm", version: "1.0.0" },
  engine: "embedded", // or "server" for PostgreSQL
  access: "write", // or "read"
});
const handle = createBdpHandler({
  baseUrl: "https://example.com/crm/",
  store: scope,
  authorize, // your check of the caller's token
});
```

Without `authorize` the scope is open, and with `access: "write"` anyone who reaches it can change your graph.

- **Types.** Each node and edge kind becomes a bead type, generated from its Zod schema. An edge also carries `source`
  and `target` as managed links. A `subClassOf` kind refines its superclass where its schema allows, so a query for the
  superclass finds it. `kinds` exposes only some of them.
- **Resources.** A record is `{kind}/{key}`, listed once under its own kind. A key that BDP cannot address, such as
  `..`, is neither listed nor served, and nor is an edge that joins one.
- **Operations.** Both kinds of access offer Show, List, query, search, graph, count, groupCount and a whole-file export,
  of data alone if asked.
  `access: "write"` adds create, update, delete and an atomic import. Writes go through TypeGraph's collections in one
  serializable transaction, so your schemas, unique constraints, cardinalities and `onDelete` policies decide what is
  stored. A write that breaks one is refused and leaves nothing behind.
- **Your own operations.** `packages` installs further operations over the same resources. `writes` and `invariants` add
  code and rules to the graph's own kinds.
- **Idempotency keys.** Add `replayNodes` and `replayIndexes` from the same module to your graph definition, and the scope
  saves the reply each key earned. Without them it refuses a key with `501`.

The scope is unversioned: it has no revisions, history, change log or `ifRevision` guard. Guard a write with
`precondition` instead. A record holds no BDP metadata, an edge cannot change its endpoints, and a caller's
`provenance` reaches your operations but is not recorded. On PostgreSQL, pass your `pg` pool to `guardPool` from
`@nicia-ai/typegraph-bdp/postgres`: without it, a connection that drops during a transaction can end the process or
never return to the pool. Leave out `package.authority` and it is derived from the definition, so a changed graph
never publishes its new types under the old name.

The packed package installs the `typegraph-bdp` binary with the same argument and environment contract as
`pnpm start`. Run `typegraph-bdp --help` to see its usage.

- [Architecture](./docs/architecture.md)
- [State machines and formal models](./docs/state-machines.md)
- [Pin and test evidence](./docs/upstream-feedback.md)
