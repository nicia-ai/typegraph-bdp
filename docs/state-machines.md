# State machines

| Machine | Implementation | States | Actions | Verification |
| --- | --- | --- | --- | --- |
| Resource lifecycle | [Resource plan](../src/domain/resource-lifecycle.ts), [Core writes](../src/engine/core-writes.ts), [TypeGraph Calls](../src/adapters/typegraph/calls.ts) | Absent, live, retired, with immutable revision history | Create, update, delete, import, read, restart; each over a keyed or unkeyed Call | [TLA+ model](../specs/ResourceLifecycle.tla), [plan matrix](../test/unit/resource-lifecycle.test.ts), [engine traces](../test/unit/resource-lifecycle-conformance.ts) |
| Segmented import | [Import steps](../src/domain/import-transfer.ts), [kept transfers](../src/adapters/typegraph/import-segments.ts), [HTTP import](../src/http/transfer.ts) | Issued, settled, expired, for each step of one upload | Send a segment, send it again, close the file, expire, restart | [TLA+ model](../specs/ImportTransfer.tla), [transition matrix](../test/unit/import-transfer.test.ts), [HTTP traces](../test/unit/import-transfer-conformance.ts) |
| Paged reads | [TypeGraph cursors](../src/adapters/typegraph/cursor.ts), [Engine reads](../src/engine/reads.ts), [HTTP reads](../src/http/reads.ts), [change log](../src/http/changes.ts), [export](../src/http/transfer.ts) | First part, continuation bound to its read and cut, change log resumed after an ordinal | Revisions, export, List, follow a page's link, change log read, interleaved Call | [TLA+ model](../specs/Pagination.tla), [HTTP traces](../test/unit/pagination-conformance.ts) |
| Racing Calls | [Call runner](../src/engine/run-call.ts), [TypeGraph Calls](../src/adapters/typegraph/calls.ts), [Replay records](../src/replay-log.ts) | Pending Calls, durable winner, delivered reply or retryable outcome | Race keyed creates, conflicting keys or guarded updates; drop a reply, roll back, restart, retry | [TLA+ model](../specs/CommitRace.tla), [SQLite race traces](../test/unit/commit-race-conformance.ts) |
| PGlite data directory lock | [Data directory lock](../src/adapters/typegraph/data-dir-lock.ts), [PGlite store](../src/adapters/typegraph/pglite.ts) | Free, held, stale with a dead holder, reclaim in progress through succession files | Acquire, publish, probe, succeed, verify, evict, tidy, release, crash, restart | [TLA+ model](../specs/DataDirLock.tla), [file-system traces](../test/unit/data-dir-lock-conformance.ts) |
| Nicia reply claim | [Reply claims](../src/adapters/nicia/replies.ts), [SQLite reply log](../src/adapters/nicia/sqlite-replies.ts) | Free, claimed, settled | Look up, claim, write, settle, release before a write, cut off, ask again | [TLA+ model](../specs/ReplyClaim.tla), [gateway traces](../test/unit/reply-claim-conformance.ts) |
| Issue claim and closing | [Issue lifecycle](../src/domain/issue-lifecycle.ts), [operations](../src/packages/issue/transitions.ts), [Core edits](../src/packages/issue/writes.ts) | Unassigned, assigned, claimed, lapsed, closed | Claim, heartbeat, release, reclaim, close, reopen, defer, reassign, restore | [Transition matrix and generated runs](../test/unit/issue-lifecycle.test.ts), [operation tests](../test/unit/issue-operations.test.ts) |
| Control-plane store | [Store lifecycle](../src/domain/store-lifecycle.ts), [Store shell](../src/control-plane/store-shell.ts), [Store object](../src/control-plane/store.ts) | Starting, absent, opening for a start, create, or request, open, failed | Start, create, open, fail to open, request, destroy, evict | [TLA+ model](../specs/StoreLifecycle.tla), [shell traces](../test/unit/store-lifecycle-conformance.ts), [transition matrix](../test/unit/store-lifecycle.test.ts), [workerd store tests](../test/unit/control-plane.test.ts) |

An issue's claim has no model of its own: each event is one Call, so a race is the one Racing Calls covers.

Each TLA+ model has an exhaustive bound, mutation checks, an API action mapping, and a non-trivia TypeScript
[AST lock](../specs/spec-lock.json). The trace tests exercise the public port or HTTP wire at `hidden: 0`. A
control-plane store's object delivers its lifecycle events one at a time, but it can be evicted between any two
storage calls, so its pure transition and the shell that carries out its effects are modeled together in TLA+. The
standalone Worker's single scope is not a machine here: it caches one open, and a failed open is reported, answered
`503` with `Retry-After`, and dropped so the next request opens again ([workerd test](../test/unit/worker.test.ts)).

## Resource lifecycle

The model follows Core in BDP `0.2.3-rc.8.1.3`, pinned at commit
[`55ee8243`](https://github.com/gastownhall/bdp/blob/55ee8243499dbd1008488333eda929a7bad5044d/specs/src/packages/core/core.lumen.md).
It uses one versioned scope with permanent IDs, two resource IDs, two distinct live bodies (a tombstone is `0`), and
one replay key. Every write is a Call: the log records `call-enter`, the write's one effect if it has one, and
`call-leave` in one transaction, and a keyed Call saves its reply in that transaction too. A retired ID keeps its
tombstone as its last revision, and a pinned read still resolves it and every earlier revision.

Its invariants: one event per revision, a revision always changes state, and a saved reply is one the Call earned.
Its action properties: the log is append-only; a Call settles once; a rollback leaves nothing; a replay returns the
original reply, and a key binds that reply; a create never reuses an ID; reading an absent or retired ID says which;
guards (`ifRevision`, preconditions, `ifAbsent`) hold; an unchanged write, a dry run and a refusal log nothing beyond
their frames; and an import never overwrites without `replace`. The exhaustive check explores three revisions per ID.

The model leaves out a delete that retires annotations with their target, and package operations that write several
resources in one Call. The [package tests](../test/unit/annotation-operations.test.ts) check those.

The trace driver runs Calls through the SQLite store port, reads persisted history and the change log, maps opaque
revision tokens to history positions and transactions to ordinals, and checks scripted and generated runs: guarded
writes, upserts, dry runs, imports, pre-commit failures, restarts and pinned reads. The model projects user data
with fixed types; installed descriptors are not written to the change log.

## Paged reads

The model interleaves up to three writes across three IDs with every read a scope delivers in parts. Each part reads
the cut the first part fixed. Revisions and export continue by a signed cursor that their caller sends back with the
request, so a continuation that names another read or target is refused. List continues by a page's link, which holds
the whole request and can be followed more than once. The change log is resumed after an ordinal its caller names, and
one past its head is refused. Its properties: the log frames each Call's revision between its enter and leave events; a
cursor is bound to its read and target, an export continuation also to its limit, a limit of zero is refused, and a
refused read moves no cursor; a continuation keeps its cut however many writes land; an export is framed by its
opening and closing records and counts what it delivered; a current-state export lists resources in the order they
were created; and a List or a reading of the log holds what the log itself says it should.

The HTTP trace driver continues each window with its actual `next` link, maps returned revision tokens to the change
log, and observes window contents, link presence, `Cache-Control: no-store` and problem replies. Scripted and
generated traces interleave Calls with first windows, continuations and change log reads. The negative trace claims a
change log read carried a link.

## Segmented import

A backup sent over several requests is a chain of steps. The sender's `BDP-Import-Key` addresses the first, and each
accepted segment settles its step and issues the address of the next. The segments are kept beside the graph they will
change, and nothing of the file is published until the segment that closes it arrives and the whole imports in one
transaction. A settled step gives every identical retry the reply it gave first, and refuses different bytes, options or
metadata. A step left alone for 24 hours expires.

The [model](../specs/ImportTransfer.tla) takes an upload through three steps, each sent with either of two parts or
the closing one by either of two senders, with a fault before any commit, a restart and an expiry at any point. Its
invariants: a scope shows none of a file or all of it, in order; the parts of a live transfer are kept; and a transfer
has one open step. Its action properties: a settled or expired step never changes, a retry is given the reply its step
holds, and a refusal or fault changes nothing.

The trace driver uploads over HTTP, sends each step again before and after a restart, fails commits, moves the clock
and records what the scope shows after each reply. Two identical first requests sent at once get one reply. The
negative trace shows part of a file before it is whole.

## Racing Calls

Two callers on one SQLite file or PostgreSQL database each send one Call and may lose its reply and retry. In
`keyed-create` both send the same request under one key; in `key-conflict` each sends its own request under one key;
in `guarded-update` each updates one resource from the same revision, unkeyed. The model allows every serial order
and at most one commit. A keyed retry replays the original reply; a retry of a conflicting key is refused; a guarded
retry from the stale revision faults `revision-mismatch`. A rollback leaves the slot to the other caller or a retry,
and a lost reply keeps any commit. Its properties: a commit is durable, the log records only accepted Calls, and every
delivered reply matches what committed.

The trace driver starts both Calls before awaiting either, then uses the persisted history and change log to record
the durable winner, after the race and after reopening. It requires a serialization that matches every observed
reply, write, rollback and retry. The negative trace attributes a second commit to a retry.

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

## Nicia reply claim

A Brain commits a write on its own, not in a transaction with the gateway's reply log. So a keyed Call claims its key
before it can write and settles it with the reply afterwards. Two callers share one key, and either may be cut off at
any point after its claim. The invariants: at most one write lands; a key is free only while nothing was written; and
a success is reported only for a write that landed and was settled. A settled key stays settled.

A Call that fails before it sends its write releases the key. One that is cut off after that leaves the key claimed,
and every later use of it answers `503 temporarily-unavailable` until the log drops the key, because nobody can say
whether the write landed. The model leaves out refusals, which settle like a success, and that retention.

The trace driver races two gateways that share one SQLite reply log, injects a failure before the write, a lost
answer or a gateway that dies before it settles, and checks each log transition, each write and each HTTP reply. The
negative trace claims a second write after a lost answer.
