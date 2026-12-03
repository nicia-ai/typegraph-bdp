# State machines

| Machine | Implementation | States | Actions | Verification |
| --- | --- | --- | --- | --- |
| Resource lifecycle | [Resource plan](../src/domain/resource-lifecycle.ts), [TypeGraph store](../src/adapters/typegraph.ts) | Absent, live, retired, with immutable revision history | Create, claim, put, patch, delete, read, reopen | [TLA+ model](../specs/ResourceLifecycle.tla), [SQLite traces](../test/unit/tla-conformance.test.ts) |
| Page traversal | [TypeGraph pages](../src/adapters/typegraph/pages.ts), [HTTP handler](../src/http/handler.ts) | Initial page, snapshot continuation, changefeed continuation at or behind head | List, history, pull, interleaved commit | [TLA+ model](../specs/Pagination.tla), [HTTP traces](../test/unit/pagination-conformance.ts) |
| Intrinsic descriptors | [Intrinsic lifecycle](../src/domain/intrinsic-lifecycle.ts), [TypeGraph intrinsics](../src/adapters/typegraph/intrinsics.ts) | Absent, active at a descriptor revision, ended | Activate, withdraw | [Transition matrix and properties](../test/unit/intrinsic-lifecycle.test.ts), [SQLite storage tests](../test/unit/storage-sqlite.test.ts) |
| Racing commits | [TypeGraph store](../src/adapters/typegraph.ts), [Resource plan](../src/domain/resource-lifecycle.ts) | Pending calls, durable winner, delivered reply or retryable outcome | Race guarded updates or keyed creates, drop a reply, roll back, reopen, retry | [TLA+ model](../specs/CommitRace.tla), [SQLite race traces](../test/unit/commit-race-conformance.ts) |

Each TLA+ model has an exhaustive bound, mutation checks, an API action mapping, and a non-trivia TypeScript
[AST lock](../specs/spec-lock.json). The trace tests exercise the public port or HTTP wire at `hidden: 0`. The
intrinsic descriptor lifecycle runs once per scope configuration inside one transaction, so it uses a pure transition
with an exhaustive matrix test instead of a TLA+ model.

## Resource lifecycle

The model follows BDP Core 0.2.3, pinned at commit
[`38eedfb4`](https://github.com/gastownhall/bdp/blob/38eedfb480ca6268894c121dc9281f521091e6f8/specs/src/core/core.lumen).
It uses one permanent, versioned scope, two resource IDs, two distinct live bodies, and one create replay key.
A retired ID keeps its tombstone as the final revision. A pinned read can still resolve the tombstone and earlier
revisions. A token for a different identity or an unminted revision yields `resource-not-found`.

Each effective write appends exactly one revision and one change event in the same transaction. A create replay key
is bound by that transaction. Stale guards, equal writes, dry runs, repeated deletes, replays, and faults at the
pre-commit boundary leave history and the changefeed unchanged. The exhaustive check explores up to three revisions
per ID so that a forbidden live revision after a tombstone is reachable in a mutant. Conformance traces use a higher
revision bound.

The trace driver reads persisted history and events through the SQLite store port. It maps opaque revision tokens to
history positions and transaction markers to changefeed ordinals. Scripted and generated calls check guarded writes,
pre-commit failures, reopen, and returned pinned representations. Replay bindings are observed through create replies.
The resource model projects user data with fixed types and authority. Intrinsic descriptors have separate storage and
do not consume user changefeed ordinals.

## Page traversal

The page model bounds user data to four writes across two IDs. List and revision cursors retain the snapshot cut
captured on the first page and bind the stream and selection. Lists page through filtered live representations in
identity order. Revision pages traverse history in commit order, including tombstones. A changefeed cursor tracks an
ordinal in the live log and remains usable at the head, including after an empty page. The model also checks the
configured list cap and the mutual exclusion of `after` and `from`.

The HTTP trace driver sends actual continuation tokens, maps returned revision tokens to independently read changefeed
events, and observes page contents, head flags, cursor presence, and problem replies. Scripted and generated traces
interleave writes with list, history, and changefeed reads. The trace list filter scopes observations to user resources.
The negative trace removes the cursor from an empty head response.

## Racing commits

Two connections to one SQLite file or PostgreSQL database race using either one shared create replay key or the same
compare-and-swap revision. The model
allows both serial orders and one effective commit. A keyed retry returns the original reference without a transaction.
A guarded retry using the stale revision returns `revision-mismatch`. A staged rollback leaves the slot available to
the other caller or to a retry. Dropping the reply after the call finishes preserves any committed result.

The trace driver starts both calls before awaiting their replies and uses the persisted revision history and changefeed
to record the durable winner after the race and after reopening. It requires at least one of the two possible
serializations to match all observed replies, writes, rollbacks, and retries. The negative trace attributes a second
commit to retrying a lost response.

## Intrinsic descriptors

`sys/capabilities` and `sys/changes` are derived from the scope configuration. Each activation reads the latest stored
revision of each reserved identity at the current intrinsic cut and applies one event: activate at the configured
descriptor revision, or withdraw when the configuration omits it. The transition returns the next phase and the storage
effects in order. The first activation registers the identity in the inventory. A different revision ends the active one
and appends the new one. Withdrawal ends the active revision, and a later activation appends a fresh one. If the same
revision stays active, its stored body is verified against the configured one. A reactivated descriptor revision that
was stored before gets a new revision token, so earlier pinned reads keep resolving to their original body. Effects run
in the activation transaction and advance the intrinsic cut without consuming user changefeed ordinals.
