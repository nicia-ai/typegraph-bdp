# Architecture

`src/cli.ts` configures one BDP scope, opens its provider, and owns the lifetime of its listener and storage connection.
`src/node-server.ts` bridges Node HTTP to the Fetch `Request` and `Response` API. `src/http/` owns scope discovery,
routing, input validation, and translation between HTTP and the provider port. Embedders can call `createBdpHandler`
with Fetch requests directly.

## Provider port

`src/store.ts` defines `BdpStore`, the typed set of resource and changefeed operations. A read-only provider can supply
just `get`. Discovery advertises the available operations using the scope's configured revision and ID models. BDP
representations, filters, and errors use the shared schemas in `src/contracts.ts`.

| Layer | Responsibility |
| --- | --- |
| `src/domain/` | Pure resource transitions, JSON Patch, filters, and deterministic comparison |
| `src/graph.ts` | The persisted TypeGraph graph: node schemas, indexes, and the inventory order key, independent of the storage engine |
| `src/adapters/typegraph.ts` | Persist versioned representations in any TypeGraph backend, issue signed cursors, and atomically commit resource revisions, replay keys, and change events |
| `src/adapters/typegraph/sqlite.ts` | Open the local SQLite backend, retry calls that meet a busy writer slot, and classify its faults as internal |
| `src/adapters/typegraph/pglite.ts` | Open an embedded PGlite data directory, admit one process to it at a time, and classify its faults as internal |
| `src/adapters/typegraph/postgres.ts` | Open the scope on a caller-owned `pg` pool, serialize writers with an advisory lock, and classify faults as upstream |
| `src/adapters/nicia.ts` | Verify Brain identity, validate upstream responses, and project full receipted point reads |
| `src/adapters/graph-scope.ts` | Serve an existing TypeGraph graph read-only: nodes and edges as typed resources, listed by kind in each kind's id order |
| `src/adapters/graph-scope/type-defs.ts` | Lower each kind's Zod schema to a BDP `TypeDef` and name types by the kebab-case kind path |
| `src/parsing.ts` | Parse JSON once and validate it with the schema for its boundary |

The JSON parser compares each numeric wire token with its serialized value. A write that would lose precision
returns `validation-failed` before a transaction begins. Write equality treats an omitted or null scope as the same
local reference and preserves the distinction inside opaque JSON bodies and metadata. Registered media types acquire
an authority from the bundled IANA registry snapshot when the writer omits one.

Every engine runs the same TypeGraph graph and commit path. A commit reads the scope ordinal and writes its successor,
so each backend supplies transactions that admit one writer at a time and read from one snapshot. SQLite has a single
writer slot and PGlite runs one session. On a PostgreSQL server each write takes a scope-wide
`pg_advisory_xact_lock` before its first read and runs at read committed, so later statements see every earlier
commit. Reads run at repeatable read. Writers queue on the lock instead of aborting and retrying, which matters
because every write contends on the same scope row. Opening a store also takes a session lock, because TypeGraph
creates its tables with `CREATE TABLE IF NOT EXISTS`, which is not safe against a concurrent creator.

Lists read an indexed inventory in identifier order. A signed continuation records the last key, selection,
and snapshot, so interleaved writes cannot change the remaining pages. Revision history uses commit order. Scope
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
access. Replies carry `Vary: Accept, format` because reads negotiate their transport on those headers.
