# Architecture

The provider serves one BDP `0.2.3-rc.8.1.3` scope per store. It is layered from the outside in: entry points own lifetimes,
`src/http/` owns the wire, `src/store.ts` is the port, `src/engine/` runs Calls and installs packages, the TypeGraph
adapter owns storage, and `src/domain/` holds pure rules.

## Entry points

`src/cli.ts` configures one scope, opens its store, and owns the lifetime of its listener and storage connection.
`src/node-server.ts` bridges Node HTTP to the Fetch `Request` and `Response` API. It streams each request body to the
handler, which owns the body limit, and discards whatever a refused upload still sends. `src/worker.ts` is the standalone
Cloudflare entry: one Durable Object serves one scope at `BDP_SERVICE_URL`, admitting requests by `BDP_AUTHENTICATION`.
`src/control-plane/` is a separate Worker that creates and deletes stores, each a scope in its own Durable Object, and
routes a store's requests to it. A store's object keeps its endpoint and its access, `unauthenticated` or a bearer
token's digest, beside its TypeGraph tables; without that record it answers `404`. The control plane is the only code
that imports Hono, and nothing outside it imports the control plane, which ESLint enforces. Both Workers open a scope
through `src/durable-scope.ts`, wrap every reply in `src/worker-shell.ts` (which adds `no-transform` so Cloudflare's
edge keeps the strong ETag), and compile against their own generated Workers runtime types.

## The HTTP face

`createBdpHandler({ store, baseUrl, about?, authorize?, reportFault? })` in `src/http/handler.ts` serves a scope. A
request meets, in order: a CORS preflight (answered before `authorize`, since browsers send none with credentials),
route parsing, the contract it names in `BDP-Version`, authorization (the root descriptor is exempt), the route's
refusal, the method check (`405` with `Allow`), its service metadata, the `bdp-format` parameter (which stands in for
`Accept`), then dispatch. Every reply carries `BDP-Version`, `Access-Control-Allow-Origin: *`, the exposed BDP headers
and `Vary`. A successful read is `no-cache`, and `private` too where the scope authorizes, so it is validated on every
use. Refusals, pages, streams and `POST` replies are `no-store`.

| Module | Responsibility |
| --- | --- |
| `route.ts` | Split a path at its raw `/-/` fence into a target and an intrinsic; refuse a segment no ID can hold |
| `exchange.ts`, `metadata.ts` | One admitted request, with the contract and the service metadata its headers name |
| `query.ts` | Decode each route's query parameters once; refuse an unknown or repeated one |
| `formats.ts` | Negotiate `Accept` (RFC 9110 precedence, `q=0` exclusion), or a `bdp-format` parameter in its place, against each read's offers |
| `collections.ts`, `list.ts` | Every read that delivers a sequence. List and the two indexes also come in pages; revisions, changes and export continue by their own position and refuse a page |
| `pages.ts`, `page-position.ts`, `snapshots.ts` | A sequence as `Page` documents. A versioned scope reads each page at the moment of the first; another holds the result in memory for 15 minutes. A token carries the size, format, a digest of the caller's `Authorization` and a position in the read beneath; it grants nothing the caller could not ask for directly, so it is not signed |
| `predicates.ts` | The `type` and `body.{field}` predicates of a List, compiled to one test |
| `discovery.ts`, `overview.ts` | The root descriptor and the Markdown views of the root, `/-/capabilities` and the two indexes |
| `reads.ts` | Show, with `select` (which can expand references) and `revision` |
| `changes.ts` | The change log as JSON Lines through the head its first batch saw, or as server-sent events that resume after `Last-Event-ID`. A position is checked against the epoch of its log |
| `call-request.ts`, `../domain/query-arguments.ts` | The Request of a Call, from a `POST` body or from the query of a `GET` that a safe operation admits |
| `calls.ts` | `{operation}/-/call`: the Reply as JSON or Markdown, or a sequence as its items alone in JSON Lines or SSE. A paged Call is keyed, so its pages read the one saved result |
| `../domain/markdown.ts` | Markdown that carries the whole selected value as front matter, with one body property moved out verbatim |
| `transfer.ts` | Export as one JSON Lines file, streamed or in linked segments: current state, history, or data without its packages. Import, whole or in segments, with a dry run and a conflict policy |
| `responses.ts`, `../problems.ts` | Problem documents, `405`, `503` with `Retry-After`, and the fault reply (`500` or `502` for an upstream) |
| `body.ts` | Read every request body under its limit |
| `authentication.ts`, `bearer.ts` | The deployed admission modes and bearer token digests |

A fault is reported with a fresh cause to `reportFault` and answered without internal detail.

## The port

`src/store.ts` defines `BdpStore`. Every scope serves its catalog, its capabilities, its installed descriptors and
`get` and `list`. Each further member (`revisions`, `changes`, `call`, `export`, `import`, `importSegment`) is an
optional intrinsic, present exactly when the capabilities offer it, and the handler answers `501
capability-not-supported` for one that is absent. Three stores implement it:

| Store | Scope |
| --- | --- |
| `src/adapters/typegraph.ts` | Versioned, permanent IDs, every intrinsic, Core and Stdlib operations, the built-in Annotation, Issue and Memory packages, host packages; on SQLite, PGlite, PostgreSQL or a Durable Object |
| `src/adapters/graph-scope.ts` | Any TypeGraph graph, read-only or writable, unversioned; nodes and edges as `{kind}/{key}`, under a package generated from the graph's Zod schemas |
| `src/adapters/nicia.ts` | A Nicia Brain's records and waiting changes over its public API, unversioned, with Core writes its policy admits and a package of proposal operations; opens only once the Brain address resolves to its configured ID |

## The engine

`src/engine/` is shared by every scope. A scope supplies a transaction (`CallTransaction` in `run-call.ts`) and says what
it offers (`Offer` in `installation.ts`); the engine does the rest.

| Module | Responsibility |
| --- | --- |
| `installation.ts` | Install Set 1 (Model, Core, Stdlib) and the host's packages, withholding what the scope's `Offer` leaves out |
| `run-call.ts` | One Call as one transaction over any scope: key lookup, dispatch, and its effects, record and saved reply kept together or not at all |
| `call.ts` | Carry out a dispatched Call: bind and check its arguments against the signature, run the operation, check its result |
| `guards.ts` | Test a write's guards against the resource as a read in its transaction would show it |
| `core-writes.ts` | Core create and update: type resolution, edits, guards, protected members, managed relationships |
| `core-delete.ts` | Core delete, its preview, and consent for the resources that retire with the target |
| `implementation.ts` | The context a host operation runs in, inside its Call's transaction, over staged state |
| `graph-policy.ts` | Uniqueness, acyclicity, `restrict` and package invariants over the graph a transaction would leave, and what retires with a target |
| `workspace.ts` | What one transaction has read and staged. Nothing reaches a log-backed store until it is accepted; a graph scope writes as it stages and is rolled back |
| `presenting.ts` | Show stored resources as one read serves them, with link sources and computed properties from that read's snapshot |
| `reads.ts` | Core and Stdlib reads: list, query, search, graph, count, groupCount |
| `walk.ts` | Stdlib's graph, read outward from its roots one resource at a time |
| `import.ts` | Plan a whole backup against the destination, all or nothing |
| `data-import.ts`, `../domain/data-transfer.ts` | What a data-only file must satisfy first: both scopes have the same packages, and no reference leads out of the file |

`src/domain/packages/` turns a distribution into installed types and operations: name resolution, refinement, managed
relationships, lowering to the `BeadSchema` a descriptor carries, refusal of a union whose links are ambiguous or an
annotation out of place, and value checking.

The scope URL reaches the engine with each Call and import. A reference that spells it out means the same as one
without a scope, so `src/domain/references.ts` drops it before anything is compared or stored.

A `HostPackage` (`implementation.ts`) is a distribution with the code its declarations need:

- `operations` carries out each operation. Installation refuses one that nothing implements.
- `computed` derives each computed property, by type and property, from the resource and a `ComputedView` of the current
  store (`src/domain/computed.ts`). A refinement inherits what its ancestors supply. Installation refuses a computed
  property nothing derives. Every read applies them, pinned reads included, and no write, export or import holds one.
- `relationshipTags` says which concrete relationship each `kind` tag selects, where a type links to an abstract family.
- `writes` completes the Core writes of a type that registers no operation for them.
- `invariants` says what must hold of a type's resources and its refinements'. It is checked on the final state of every
  Call and import, history restores included.
- `retiresWith` names the property whose target a type does not outlive. Deleting that target retires it too, once the
  caller passes `cascade`.

Inside its Call an operation reads and writes through `OperationContext`. `create`, `update` and `delete` are Core
writes as a caller would make them. `maintain` updates a resource of the package's own types and may set or drop members
only the service writes; the operation answers for that type's rules. `view` is the stored state, for finding what
links to what. An implementation of a Core write ends in `proceed`, which keeps the service's members that an edit left
out, or in `complete`, which states the whole body.

`src/packages/<name>/` holds each built-in package this way: `distribution.json` generated from the pinned YAML by
`pnpm packages`, `types.ts`, `writes.ts`, `index.ts` and a file for each group of operations. `operation.ts` and
`writes.ts` beside them hold what the three share. An issue's claim and closing are one pure machine in
`src/domain/issue-lifecycle.ts`, which the operations and plain Core edits both go through.

A type with computed properties costs one read of the whole current store per request, because an inverse can come from
any resource. So does each package operation, once before its first write and once after each write it reads past. A
resource of any other type is served without it.

## Storage

Every TypeGraph backend runs the graph in `src/graph.ts` and one commit path.

| Module | Responsibility |
| --- | --- |
| `typegraph/state.ts` | The scope row every transaction starts from, and the descriptors the scope has served |
| `typegraph/log.ts` | The append-only revision log; a revision's ordinal is its change event's place in the log, and the latest revision of an ID is its head |
| `typegraph/calls.ts` | The scope log as a Call's transaction: its frames and the revisions it commits |
| `../replay-log.ts` | The reply each idempotency key earned, retained for `REPLAY_RETENTION_MS` and swept by later keyed Calls |
| `typegraph/cursor.ts` | Signed cursors bound to the scope, the read and its cut |
| `typegraph/transfer.ts` | Export at a cut, and restore |
| `typegraph/import-segments.ts` | The steps and parts of a segmented import, kept until its last segment arrives |
| `typegraph/sqlite.ts`, `pglite.ts`, `postgres.ts`, `durable-object.ts` | Open each backend, admit one writer at a time, and classify faults (PostgreSQL's as upstream) |

The change log is the revision log read in ordinal order, so no separate event is written; a Call adds `call-enter` and
`call-leave` frames around its effects in the same commit. A commit reads the scope ordinal and writes its successor,
so each backend admits one writer at a time and reads from one snapshot. SQLite has one writer slot and PGlite one
session; on PostgreSQL each write takes a scope-wide `pg_advisory_xact_lock` before its first read. Opening a store
takes a session lock too, because TypeGraph creates its tables with `CREATE TABLE IF NOT EXISTS`.

## The graph scope

| Module | Responsibility |
| --- | --- |
| `graph-scope/port.ts` | The structural part of a TypeGraph store it needs, which any typed store satisfies |
| `graph-scope/package.ts`, `json-schema.ts` | Which kinds are exposed, and the package that declares them |
| `graph-scope/reader.ts`, `records.ts` | Records as resources, each under its own kind, read at one snapshot |
| `graph-scope/writer.ts` | One staged resource written through TypeGraph's collections, and its refusals as BDP faults |
| `graph-scope/transactions.ts` | Serializable writes, bounded retry of a lost race, and undoing a refused Call |

It writes each resource as it is staged, since only the graph knows whether its constraints hold. A Call that does not
succeed is therefore rolled back, and the reply its key earned is saved in a second transaction. A crash between the two
loses only the saved refusal, so a retry runs again.

A graph scope cannot promise that what an alias names is no alias itself, so it refuses to create a Core Alias, as the
Nicia gateway does. A deleted edge's key cannot be used again, because TypeGraph revives nodes but not edges. A node
joined by an edge the scope does not expose cannot be deleted through it.

## Invariants across layers

Domain code has no I/O; adapters depend on the port and domain helpers and never on each other. An expected refusal is
a `Result<T, Fault>`; an unexpected failure is an `AppError` carrying its cause. The JSON parser compares each numeric
wire token with its serialized value and refuses one it would round. Orders are host-independent: IDs sort by code
point, which is UTF-8 byte order. [State machines](./state-machines.md) lists every modeled protocol.
