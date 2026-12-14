# Architecture

`src/cli.ts` configures one BDP scope, opens its provider, and owns the lifetime of its listener and storage connection.
`src/node-server.ts` bridges Node HTTP to the Fetch `Request` and `Response` API. It streams each request body to the
handler, which owns the body limit, and discards whatever a refused upload still sends. `src/worker.ts` is the standalone
Cloudflare entry: one Durable Object serves one scope at `BDP_SERVICE_URL`, admitting requests by `BDP_AUTHENTICATION`.
`src/control-plane/` is a separate Worker that creates and deletes stores, each a scope in its own Durable Object, and
routes a store's requests to it. A store's object keeps its endpoint and its access, `unauthenticated` or a bearer
token's digest, beside its TypeGraph tables; without that record it answers `404`. The control plane is the only code
that imports Hono, and nothing outside it imports the control plane, which ESLint enforces. Both Workers open a scope
through `src/durable-scope.ts` and compile against their own generated Workers runtime types, apart from the Node
project. `src/http/authentication.ts` owns the authentication modes both Workers share.
`src/http/` owns scope discovery, routing, input validation, and translation between HTTP and the provider
port. Embedders await `openBdpHandler`, which builds the scope's `sys/*` intrinsics and stores them in a store that
keeps them before it returns, and then call the handler with Fetch requests directly. `src/http/handler.ts` reads in
the order a request meets it: read its cause, answer a preflight, authorize, refuse a malformed cause, route, classify
a read or select a write, call the store, and finish the reply with the cross-origin headers and `BDP-Cause` that
`withReplyHeaders` in `src/http/cors.ts` also puts on every reply the Node bridge and the Workers make themselves.

## Provider port

`src/store.ts` defines `BdpStore`, the typed set of resource and changefeed operations. A read-only provider can supply
just `get`, which serves `show`. Discovery advertises the available operations using the scope's configured revision
and ID models. BDP representations, filters, and errors use the shared schemas in `src/contracts.ts`.

The handler's options are a `ScopeModel`: a versioned scope, with permanent IDs, takes any subset of `BdpStore`; an
unversioned scope takes an `UnversionedStore`, whose `get` accepts no pinned revision and which has no history,
changefeed, write, or intrinsic primitives. So the handler offers history and store-kept intrinsics wherever the store
has them, and refuses a pinned read on an unversioned scope before the store sees it. It serves an intrinsic only as
it is now: its rev is a validator for conditional reads, and a pinned read or its history is refused.

Each write returns what happened: a `WriteOutcome` is `committed`, with the ref it left current and its transaction,
or `unchanged`, for a replayed create or a write equal to the current state. A `DeleteOutcome` is one of those or a
`dry-run`. Snapshot reads (`enumerate`, `revisions`) return a `SnapshotPage` that names its `origin`, the cursor at
its first item, and whose last page alone has no cursor; a read without `after` takes a new cut. A
changefeed read starts at an ordinal or a cursor and every `ChangePage` carries the cursor that resumes it. Revisions,
page cursors, page limits, and idempotency keys are branded and created only by parsing; the handler fills an omitted
limit with the read's maximum. A GET is classified once, by `classifyRead` in `src/http/read.ts`, into the discovery
document, the OpenAPI document, an enumeration, a history read, a changefeed pull, a current or pinned resource read,
or the descriptor or a pull of a channel an enumeration or a history opened.

`enumerate` and `revisions` are channel factories, served by `src/http/sequences.ts`. The first answer carries a window
and, when more remain or `limit` is 0, a channel and a cursor, with `Cache-Control: no-store`. The channel is
stateless: its id, `sys/enumerations/<token>`, encodes the stream, the selection, the projection and the store's
signed origin cursor, so a pull resumes at the snapshot cut the opening read took and a pull without `after` starts at
the first item. Its token is minted, never written by a client, so a channel id may run to `LIMITS.channelIdLength`.
A forged token is not found; an altered origin or a cursor from another selection fails the store's signature or
binding check and is refused. The channel is never retired, so its pulls never answer 410.
Closing a TypeGraph store closes and releases its backend once, however often or concurrently `close` is called.

| Layer | Responsibility |
| --- | --- |
| `src/domain/` | Pure resource transitions, JSON Patch, filters, and deterministic comparison |
| `src/graph.ts` | The persisted TypeGraph graph: node schemas, indexes, and the inventory order key, independent of the storage engine |
| `src/adapters/typegraph.ts` | Serve the provider port from any TypeGraph backend: each write is one transaction that replays a keyed create or appends the planned revision and advances the scope, and each read is one snapshot |
| `src/adapters/typegraph/revision.ts` | Own the durable revision log: build each stored representation, read the latest revision at a cut, and read a revision row as its change event |
| `src/adapters/typegraph/scope.ts` | Own the scope state (ordinals and cursor key) and the identity and type indexes enumerations read |
| `src/adapters/typegraph/pages.ts` | Serve enumerations, histories, and changefeed pulls at a snapshot, with signed cursors from `typegraph/cursor.ts` |
| `src/adapters/typegraph/intrinsics.ts` | Store the scope's own descriptors in their own revision log, outside the changefeed |
| `src/adapters/typegraph/sqlite.ts` | Open the local SQLite backend, retry calls that meet a busy writer slot, and classify its faults as internal |
| `src/adapters/typegraph/pglite.ts` | Open an embedded PGlite data directory, admit one process to it at a time, and classify its faults as internal |
| `src/adapters/typegraph/durable-object.ts` | Open the scope on a Durable Object's embedded SQLite storage, whose transactions TypeGraph runs one at a time, and classify its faults as internal |
| `src/adapters/typegraph/postgres.ts` | Open the scope on a `pg` pool, its own or a caller's, serialize writers with an advisory lock, and classify faults as upstream |
| `src/adapters/nicia.ts` | Open a record service only once the Brain address resolves to the configured Brain ID, validate upstream responses, and project full receipted point reads |
| `src/adapters/graph-scope.ts` | Serve an existing TypeGraph graph read-only: nodes and edges as typed resources, enumerated by kind in each kind's id order |
| `src/adapters/graph-scope/records.ts` | Project graph records as BDP resources, leaving out each one whose id or endpoint BDP cannot address |
| `src/adapters/graph-scope/type-schemas.ts` | Generate each kind's JSON Schema from its Zod schema and name types by the kebab-case kind path |
| `src/parsing.ts` | Parse JSON once and validate it with the schema for its boundary |

The JSON parser compares each numeric wire token with its serialized value. A write that would lose precision, in a
body, metadata or the `BDP-Metadata` header, is refused `validation-failed` before a transaction begins, rather than
stored altered. Filters compare values by their JSON type: equality by JSON value, and the ordering operators only
between two scalars of one JSON type (numbers by value, strings by code point, false before true); a pair of two
types, and every structured value, is a no-match. Write equality treats an omitted or null scope as the same
local reference and preserves the distinction inside opaque JSON bodies and metadata. Registered media types acquire
an authority from the bundled IANA registry snapshot when the writer omits one.

Every engine runs the same TypeGraph graph and commit path. The changefeed is the durable revision log read in ordinal
order: a commit's revision row is its change event, so no separate event is written. A commit reads the scope ordinal
and writes its successor, so each backend supplies transactions that admit one writer at a time and read from one
snapshot. SQLite has a single writer slot and PGlite runs one session. On a PostgreSQL server each write takes a
scope-wide `pg_advisory_xact_lock` before its first read and runs at read committed, so later statements see every
earlier commit. Reads run at repeatable read. Writers queue on the lock instead of aborting and retrying, which matters
because every write contends on the same scope row. Opening a store also takes a session lock, because TypeGraph creates
its tables with `CREATE TABLE IF NOT EXISTS`, which is not safe against a concurrent creator.

Enumerations read an indexed inventory in identifier order. An enumeration filtered by `is-type` reads its candidates
from a type index instead: one row per type an identity has held, keyed by the type path and the identity's order key,
so an exact type is one key and an `is-a` match, the type and every path beneath it, is one key range. Every condition
is still checked against the state at the snapshot, so the index only narrows which identities are read. A signed
continuation records the last key, selection, and snapshot, so interleaved writes cannot change what a channel's
remaining pulls return.
Revision history uses commit order. Scope
capabilities and channel descriptors retain their own history across configuration changes and restarts. Their
activation does not advance the user changefeed. At the head of the feed a cursor can resume when new writes arrive.

Domain code has no runtime I/O and adapters depend on the port and domain helpers without importing each other. An
expected protocol refusal returns a `Result<T, Fault>` and the handler serializes its BDP Problem. Unexpected failures
are raised as `AppError`s with the original cause kept for diagnostics. The handler and the Node bridge pass each one
with its `BDP-Cause` to `reportFault`, which writes to stderr by default. The reply is `502` when an upstream dependency
failed and `500` otherwise, and it carries no internal detail. [State transitions](./state-machines.md)

Every reply, including preflights, refusals and transport faults, allows any origin and exposes the BDP response
headers. The handler answers `OPTIONS` before `authorize` because browsers send preflights without credentials.
Authorization reads request headers such as `Authorization`, never cookies, so the wildcard grants no credentialed
access. Replies carry `Vary: Accept, transport`: `transport` selects a pull's pattern, and every JSON read refuses an
`Accept` that excludes JSON with 406. BDP binds `transport` as a header of `pull` only; its query spelling selects the
same pattern, an omitted one is `page`, and `show`, `enumerate` and `revisions` never read it. `GET` and `HEAD` of the
root and `sys/capabilities` are answered before `authorize`, as D.2 requires. A channel's events are read through the
action fence, `GET /{channel}/-/pull`; a bare resource path is always a `show`, so `GET /sys/changes` reads the channel
descriptor, and a bare read refuses any feed control. Every `405` carries an `Allow` header naming `OPTIONS` and the
methods the scope offers at that path.
