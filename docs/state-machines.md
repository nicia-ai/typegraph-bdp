# State machines

| Machine | Implementation | States | Actions | Verification |
| --- | --- | --- | --- | --- |
| Resource lifecycle | [Resource plan](../src/domain/resource-lifecycle.ts), [TypeGraph store](../src/adapters/typegraph.ts) | Absent, live, retired, with immutable revision history | Create, claim, put, patch, delete, read, reopen | [TLA+ model](../specs/ResourceLifecycle.tla), [plan matrix](../test/unit/resource-lifecycle.test.ts), [engine traces](../test/unit/resource-lifecycle-conformance.ts) |
| Page traversal | [TypeGraph pages](../src/adapters/typegraph/pages.ts), [HTTP sequences](../src/http/sequences.ts), [channels](../src/http/channels.ts) | Opening window, channel named or not, channel pull from its first item or a cursor, changefeed continuation at or behind head | List, history, pull, interleaved commit | [TLA+ model](../specs/Pagination.tla), [HTTP traces](../test/unit/pagination-conformance.ts) |
| Intrinsic descriptors | [Intrinsic lifecycle](../src/domain/intrinsic-lifecycle.ts), [TypeGraph intrinsics](../src/adapters/typegraph/intrinsics.ts) | Absent, active at a stored descriptor revision, ended | Activate, withdraw; refuses a revision that names a different body | [Transition matrix and properties](../test/unit/intrinsic-lifecycle.test.ts), [SQLite storage tests](../test/unit/storage.test.ts) |
| Racing commits | [TypeGraph store](../src/adapters/typegraph.ts), [Resource plan](../src/domain/resource-lifecycle.ts) | Pending calls, durable winner, delivered reply or retryable outcome | Race guarded updates or keyed creates, drop a reply, roll back, reopen, retry | [TLA+ model](../specs/CommitRace.tla), [SQLite race traces](../test/unit/commit-race-conformance.ts) |
| PGlite data directory lock | [Data directory lock](../src/adapters/typegraph/data-dir-lock.ts), [PGlite store](../src/adapters/typegraph/pglite.ts) | Free, held, stale with a dead holder, reclaim in progress through succession files | Acquire, publish, probe, succeed, verify, evict, tidy, release, crash, restart | [TLA+ model](../specs/DataDirLock.tla), [file-system traces](../test/unit/data-dir-lock-conformance.ts) |
| Control-plane store | [Store lifecycle](../src/domain/store-lifecycle.ts), [Store shell](../src/control-plane/store-shell.ts), [Store object](../src/control-plane/store.ts) | Starting, absent, opening for a start, create, or request, open, failed | Start, create, open, fail to open, request, destroy, evict | [TLA+ model](../specs/StoreLifecycle.tla), [shell traces](../test/unit/store-lifecycle-conformance.ts), [transition matrix](../test/unit/store-lifecycle.test.ts), [workerd store tests](../test/unit/control-plane.test.ts) |

Each TLA+ model has an exhaustive bound, mutation checks, an API action mapping, and a non-trivia TypeScript
[AST lock](../specs/spec-lock.json). The trace tests exercise the public port or HTTP wire at `hidden: 0`. The
intrinsic descriptor lifecycle runs once per scope configuration inside one transaction, so it uses a pure transition
with an exhaustive matrix test instead of a TLA+ model. A control-plane store's object delivers its lifecycle events one
at a time, but it can be evicted between any two storage calls, so its pure transition and the shell that carries out
its effects are modeled together in TLA+. The standalone Worker's single scope is not a machine
here: it caches one open, and a failed open is reported, answered `503` with `Retry-After`, and dropped so the next
request opens again ([workerd test](../test/unit/worker.test.ts)).

## Resource lifecycle

The model follows BDP Core 0.2.3, pinned at commit
[`00080a9f`](https://github.com/gastownhall/bdp/blob/00080a9f404792bf73d5213c0998ff3213ab18b5/specs/src/core/core.lumen.md).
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

The page model bounds user data to three writes across two IDs. `enumerate` and `revisions` answer a first window
and, when more remain or the limit is 0, name a channel holding every item from the first at the cut the request
read, with a cursor where the window stops. A pull of that channel starts at its first item or after a cursor bound
to its stream and selection, keeps the cut however many writes land between pulls, and carries no cursor on its last
window. Enumerations page through filtered live representations in identity order. Revision pages traverse history in
commit order, including tombstones. A changefeed cursor tracks an ordinal in the live log and remains usable at the
head, including after an empty page. The model also checks that an enumerate limit above the configured cap clamps to
it rather than faulting, and the mutual exclusion of `after` and `from`.

The HTTP trace driver opens channels, pulls the last one named with actual continuation tokens, maps returned
revision tokens to independently read changefeed events, and observes page contents, head flags, cursor and channel
presence, and problem replies. Scripted and generated traces interleave writes with enumerations, histories, channel
pulls and changefeed reads. The trace enumerate filter scopes observations to user resources.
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

## PGlite data directory lock

PGlite does not detect a second instance on its data directory, so a lock file `<dataDir>.lock` beside it names the
holder's pid and a token minted for each acquisition. Each file is written and synced under a unique temporary name,
then linked into place. Linking fails if the name exists, so a reader never sees a half-written holder. A holder that
does not parse counts as held and is never reclaimed. Release removes the lock only while it names the releasing
acquisition, and repeated calls share one release.

A lock whose pid is dead is reclaimed through succession files `<dataDir>.lock.reclaim-<key>`. Each file is linked
once and names the walker that won the right to act for its key. The first key is the dead holder's token. When that
walker also dies, the next key is the walker's own attempt token. The winner at the end of the chain re-reads the lock,
removes it only if it still names the dead root, removes the chain, and publishes again. Attempt tokens are minted per
walk and never equal a holder token. Otherwise two chains could share one succession file, and tidying one chain would
reopen that file to a second winner. A crash between eviction and tidying leaves a succession file that names a holder
that can never return.

The model runs two processes that can crash before any step, leaving their files and a dead pid, and restart under a
new pid. It checks `AtMostOneHolder`, `LiveHolderKept`, `ReleaseOwnOnly`, and `EvictOnlyRoot` within five tokens and
one restart. Mutants encode the earlier protocol, which opened the file with `wx` and then wrote the pid, read an
empty holder as dead, reclaimed by unlinking, and released unconditionally. The model finds that protocol's three
counterexamples. A further mutant that keys walks by holder token needs a second restart to fail.

The trace driver runs the real lock over a real directory. Each simulated process has its own pid in a fake process
table and pauses before every step. Scripted runs cover refusal and handover, reclaim, two racing reclaimers, a late
reclaimer that must leave the new holder alone, an unreadable lock, and a crash before each step followed by recovery.
Generated runs interleave two contenders with crashes. The negative trace lets a second reclaimer win an existing
succession file.

## Intrinsic descriptors

`sys/capabilities` and `sys/changes` are derived from the scope configuration. The store accepts them only as one
`IntrinsicDescriptors` value: capabilities always, and the channel only for a scope with a changefeed. Each is parsed
as a local, versioned, live intrinsic resource with its own pinned identity, so a partial, duplicate, or mismatched set
cannot reach storage. Each activation reads the latest stored revision of each reserved identity at the current
intrinsic cut and applies one event: activate the configured descriptor, or withdraw when the configuration omits it.
An activation also carries the revision stored earlier under the same descriptor token, if any, and a fresh token.

The transition returns the next phase and the storage effects in order, or refuses a descriptor revision whose stored
body differs from the configured one. Each effect carries what the shell writes: `register` claims the identity on
first activation, `end` names the stored revision it closes, and `append` holds the full representation to store.
A different revision ends the active one and appends the new one. Withdrawal ends the active revision, and a later
activation appends a fresh one. A reactivated descriptor revision that was stored before is appended under the fresh
token, so no stored token ever names two bodies. Effects run in the activation transaction and advance the intrinsic
cut, without consuming user changefeed ordinals, only when there is at least one.

The store keeps these revisions so an intrinsic's rev stays stable across restarts and enumerate snapshots, but the
handler serves an intrinsic only as it is now. Core makes that rev a validator for conditional reads: it names no
revision, so a pinned read or the history of an intrinsic is refused with `400 invalid-parameter`.

## Control-plane store

Each store the control plane creates lives in its own Durable Object, and the object's phase is one value of the store
lifecycle. The object starts, creates, destroys, and opens inside `blockConcurrencyWhile`, so it delivers one event at a
time and no other event arrives while it is starting or opening. Each transition returns the next phase and the effects
the object carries out in order; an event a phase never receives is a refusal, which the object treats as a fault.

A starting object with a store record opens it. One without a record is absent, and it erases anything a create left
before it could write the record. A create opens the new store's database first and writes the record only after the
open succeeds; a failed open erases what it wrote, returns the object to absent, and answers `503`, so a failed create
leaves nothing behind. A record that cannot open puts the object in failed instead of throwing out of
`blockConcurrencyWhile`, which would reset the object on every event. A request to a failed store retries the open:
it is served if the open succeeds and answered `503` with `Retry-After` otherwise. Destroying an open or failed store
erases its storage; destroying an absent one answers `404`.

The [shell](../src/control-plane/store-shell.ts) delivers each event and carries out its effects over a storage port:
`hasRecord`, `readRecord`, `openScope`, `writeRecord`, and `deleteAll`. The object passes its own storage and its
calls through it, so the shell is the code the model describes.

The [model](../specs/StoreLifecycle.tla) takes one storage call per step, with the transition and effects that
follow it. Each storage call may fail: a failed presence read counts as a record, an open may write tables before it
fails, and a record is written whole or not at all. The object can be evicted before any step, forgetting its phase and
call while its storage stays. A ghost records whether the stored tables come from a create whose open succeeded. The
model has no counters and explores 45 distinct states. Its invariants:

- Between calls an absent store holds neither tables nor a record.
- An open store holds its record and tables.
- A record exists only beside tables a create opened.
- A request is served only by an open store.

Its action properties: a failed create leaves nothing, a delete leaves nothing, a `created` reply follows the record's
write, and a stored record is erased only by a delete. A failed presence read on an object that holds nothing puts it
in failed, so it answers `503` rather than `404` until it starts again, and declines a create the same way, for a retry;
the model allows that and does not claim the converse of the first invariant for a failed store.

Mutation tests break each invariant and property: a start that does not erase, a failed create or a delete that keeps
storage, a create that skips or front-runs its record write, a failed store that serves, and a request whose failed
open resets the store. The trace tests run the real transition and shell over an in-memory storage port that pauses
every storage call, and check at `hidden: 0` a create, serve, restart, and delete; a failed stored open and its
recovery; every failing create step; failed presence reads; an eviction before each storage call; random calls,
outcomes, and evictions; and a forged trace in which a failed create keeps its tables. The matrix test checks every
phase against every event for the next phase, the ordered effects, purity, schema validity, and coverage of every
refusal, effect, and reply. The phase graph test projects the model's reachable states onto `phase` and requires
the same phase changes as the transition, apart from eviction, each taken by a spec action its event maps to. The
workerd tests break a store's graph schema through the harness's SQL access to drive
the failed phase, its `503`, its recovery once the schema is repaired, and its deletion.
