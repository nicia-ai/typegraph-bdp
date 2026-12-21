# BDP review for the Basis and Core split

15 December 2026 · [Published Core at 334454a4][published] · [Basis proposal at a1166c25][basis] ·
[Candidate Core writes][writes] · TypeGraph at `93529d9`

> **Status, 21 December 2026.** #951 merged on 17 December and the split is now the only source on upstream `main`. The
> review below is unchanged. Outcomes at [`43475b41`][rc7]:
>
> | Decision | Outcome |
> | --- | --- |
> | 1. Approve the scope of a cascade | **Open.** No plan token; execution recomputes the set. |
> | 2. Recover a call after its signature changes | Adopted in Protocol §5.8, including the result-unavailable code. |
> | 3. Publish a commit atomically | Adopted with `lastInTransaction`. A patch applies only to its matching predecessor, but `previousRevision` stays optional. |
> | 4. Preserve retired identities | Adopted for history files. A current-state export still omits retired heads. |
> | Make `list` optional | Not adopted. It is in the required minimum. |
> | Distinct wire identifier | Adopted. The descriptor names the candidate, `0.2.3-rc.7.0`. |
> | Incarnation guard for reusable IDs | Not adopted. |

**Adopt the split. Keep the current wire contract until a client can discover the replacement and pass the migration
tests below.** The most important new decision is what a caller consents to when a write affects several resources.
That decision connects delete preview, recovery after a lost reply and replay of the change log.

This review supplements the [feedback tracker](./upstream-feedback.md) and [earlier review](./bdp-protocol-review.md).
Upstream main matches the local pin. [#951][pr] is a separate proposal. Its [review guide][guide] and candidate
package describe choices the team can still change. The TypeGraph observations below exercise today's direct
primitives in disposable SQLite stores through the Fetch handler. The proposed Call and restore cases are design tests.

## Decisions before adopting the write package

### 1. Let a caller approve the scope of a cascade

[Basis §1.7][edges] leaves endpoint revisions unchanged when a relationship changes. The
[candidate delete][delete] checks the target revision, previews a closure and replans atomically on execution.
That preserves graph integrity. It still allows the user to delete something they never saw.

1. Preview deleting A at r7. The receipt lists dependent edge E.
2. Insert another cascading edge F to A. A is still at r7.
3. Confirm with a fresh key, `cascade: true` and `ifRevision: r7`. The new closure includes F.

Keep the existing behavior for callers that intend to delete **whatever depends on A at commit time**. For a CLI
confirming a preview, let the receipt carry an opaque plan token. Check it against the authorized closure in the
commit transaction. If it changed, return a declared stale-plan failure with zero deletions and ask for a new preview.
The token needs no lock. Include identity generations where names are reusable. Test insertion, removal and
replacement of a dependent between preview and execution. A retry key alone cannot connect two distinct requests.

### 2. Recover an old invocation after its signature changes

The [candidate replay rule][replay] already saves the effective owner. [Basis §5][call] binds named arguments before
dispatch. Specify the order when a retry arrives after the operation was upgraded or removed.

Suppose version 1 accepts `target`, commits, then loses its reply. Version 2 requires `targets`. A replica checking
the new signature first could return a fresh 400 for a write that already committed. A caller could then submit a
second write under a new key.

After authenticating and decoding the envelope, look up the original key within its caller, scope and entry point.
Compare logical inputs under the saved contract and check current permission before disclosing the result. Only
a new invocation binds against the current signature. Retain the original receipt or an explicit outcome indicating
that execution settled and the result is unavailable. Specify concurrent duplicates and the guaranteed retention
window together. A generic client needs to know when automatic retries must stop.

Test with a restart, another replica, a changed binding and changed `Accept`. Assert one effect and one original
invocation. Also test a changed target, an in-flight duplicate and an expired retention window. A different target
should fail before dispatch under [Donna's proposal][outcomes]. That proposal explicitly leaves direct writes alone.

### 3. Define what a change consumer can publish atomically

Under [Basis §4.5][changes], a transaction changing A and E can span two responses at `limit=1`. An SSE reader
may wait indefinitely after the last event. Gaps are legal. A transaction ID establishes membership but cannot
tell a reader when the group is complete. A CallLeave can cover several commits and direct writes need no frame.

Keep event-by-event consumption cheap. For scopes promising atomic replication, require contiguous resource events
per commit and a final marker for the reader's visible group. Persist the checkpoint with the completed group.
Test a disconnect after A, then deliver E and leave the feed idle. The replica must publish A and E together
exactly once. TypeGraph currently [writes one revision per transaction][store], which hides this distinction.

There is a second problem even with one event. The [patch arm][patch] requires a matching predecessor, but
[provenance][provenance] makes `previousRevision` optional and unversioned resources have no revision. Require a
verifiable base for a delta and a full post-image otherwise. Test a reader holding r5 when a patch needs r6 to
produce r7 and the current head has already advanced to r8. Reading the latest head cannot reconstruct r7.

### 4. Preserve retired identities when promising recovery

[Basis §6][backup] omits retired heads from current-state exports. On a permanent scope, create and retire A before
the cut, then restore into an empty store and follow changes strictly after the cut. The retirement is absent from
both inputs. The destination can mistake A for an unused name. Even an unversioned permanent store needs this fact.

Distinguish a copy of live data from recovery of the original scope. For the latter, include retired-ID reservations
or require a format that preserves them. Declare the file mode in `ExportBegin` and refuse an unsupported restore
before applying records. Test that A remains retired, an ordinary exact-ID create still fails and any promised
historical pins resolve. Compare with the [faithful restore ruling][restore] and [existing question on #944][pins].

Also reconcile that ruling's treatment of computed members with [Basis §1.9][computed]. Preserve stored read-only
values. Recompute derived fields from restored data. If historical display values matter, describe them separately
as observations. Two exports of unchanged A can legitimately disagree about `isBlocked` after B closes.

## How I would answer the other questions in #951

| Decision | Recommendation |
| --- | --- |
| Minimum provider | Require discovery and `show`. Make live list independently advertised. Nicia can resolve known IDs but cannot guarantee a complete walk. A read-only scope should need no fictitious write descriptors. |
| Discoverability | A scope claiming Core writes should expose installed bindings and supported operations before the first edit. Keep caller permission separate. Publish a distinct wire identifier for the incompatible contract. |
| Write ownership | Keep a stable generic entry point for a single target. Have the server enforce the effective type owner's rules. Preserve the plural operations, input order, partial results and overlap handling. Never retry through another entry point. |
| Reusable IDs | Offer an incarnation guard on update and delete. Test a delayed first request against a replacement with identical content. Even perfect replay protection has no prior receipt for that request. |
| Queries | Keep the live UTF-8 list, fixed history and snapshot export distinct. Move rich selection as a unit. Keep projected results distinct from complete replacement inputs. |
| Package migration | [#951][pr] reports 34 of 90 staged paths reaching nine missing names. Rebuild the full package graph and regenerate clients before retiring those names. Test behavior separately from dependency resolution. |

## What changed in the feedback queue

- **Already raised.** The last paragraph of [our #952 comment][after] asks for `after` alone. Keep it as an
  outstanding editorial clarification. Current Core requires the opening cut whenever `enumerate` is offered.
  The [graph adapter](../src/adapters/graph-scope.ts) serves a live view. Unversioned storage grants no exemption.
  A provider can retain a snapshot independently of revisions or omit this optional primitive.
- **Acknowledged in the design.** [Basis §5.9][frames] calls for correlation by call ID and discusses disconnected
  readers and omitted results. The shared envelope still makes `callId` optional. Require it on both frame variants
  and test one close after disconnect. [#718][schema] has a ruling. The remaining work is in schema generation.
- **Keep separate.** Current Core requires anonymous discovery and names reflected BDP headers in `Vary`.
  Multi-scope disclosure and the cost of varying on a cause are policy questions. For cursor binding specify a
  stable caller identity and recheck access on each page. Define how anonymous and shared views behave.
- **Local follow-through.** Test both intrinsic pin and history refusals in the [probe](../scripts/probe-bdp-core.mjs).
  Test browser access to both headers on [#955][cors]. Clarify whether a superset catalog qualifies as a scope
  description or omit the optional link. Re-run the upstream kit separately against a recorded revision.

## Observations on the current provider

| Exercise | Observed behavior |
| --- | --- |
| Read only `/body/title` and PUT that representation with the returned `If-Match` | The full and partial reads had the same ETag. PUT succeeded and removed `state`. Make clients use guarded patches for partial edits. |
| Create A, edit A, repeat the create key for A and then B | Both retries returned 201 with A's original revision. B returned 404. Preserve the first behavior. Decide the second independently for direct create. |
| Create A, delete A, read A, create A again | 201, 200, 410, 409. Current enumeration omitted A. History retained the tombstone. The provider does not implement export or restore. |
| Open a projected enumeration over a and z, insert b, resume with only `after` | The continuation omitted b and kept the title projection on z. This tested the versioned SQLite adapter. |
| Compare IDs with the same prefix followed by U+10000 and U+E000 | SQLite returned U+10000 first under the [current ordering](../src/graph.ts). [Basis list][list] requires U+E000 first. Test both ordering and the exclusive bound at page size one. |
| Read an intrinsic with its validator as a pin, then request its history | Both returned 400 `invalid-parameter`. The probe currently accepts broader outcomes. |
| Request unsupported export | 405 carried `Allow: OPTIONS`. The exposure list included `Retry-After` and omitted `Allow`. I inspected headers only. Proposed Basis uses 501 for an absent capability. |

[published]: https://github.com/gastownhall/bdp/blob/334454a4fbece71f7b3c6ec14532acecd91de4b7/specs/src/core/core.lumen.md
[pr]: https://github.com/gastownhall/bdp/pull/951
[basis]: https://github.com/gastownhall/bdp/blob/a1166c252a21650be3770a3293fd7c95a1187d58/specs/src/core/basis.lumen.md
[guide]: https://github.com/gastownhall/bdp/blob/a1166c252a21650be3770a3293fd7c95a1187d58/docs/design/basis/review.md
[writes]: https://github.com/gastownhall/bdp/blob/a1166c252a21650be3770a3293fd7c95a1187d58/docs/design/basis/core-package.lumen.md
[delete]: https://github.com/gastownhall/bdp/blob/a1166c252a21650be3770a3293fd7c95a1187d58/docs/design/basis/core-package.lumen.md?plain=1#L146-L179
[replay]: https://github.com/gastownhall/bdp/blob/a1166c252a21650be3770a3293fd7c95a1187d58/docs/design/basis/core-package.lumen.md?plain=1#L59-L65
[edges]: https://github.com/gastownhall/bdp/blob/a1166c252a21650be3770a3293fd7c95a1187d58/specs/src/core/basis.lumen.md#s1-7
[computed]: https://github.com/gastownhall/bdp/blob/a1166c252a21650be3770a3293fd7c95a1187d58/specs/src/core/basis.lumen.md#s1-9
[call]: https://github.com/gastownhall/bdp/blob/a1166c252a21650be3770a3293fd7c95a1187d58/specs/src/core/basis.lumen.md#s5
[changes]: https://github.com/gastownhall/bdp/blob/a1166c252a21650be3770a3293fd7c95a1187d58/specs/src/core/basis.lumen.md#s4-5
[frames]: https://github.com/gastownhall/bdp/blob/a1166c252a21650be3770a3293fd7c95a1187d58/specs/src/core/basis.lumen.md#s5-9
[backup]: https://github.com/gastownhall/bdp/blob/a1166c252a21650be3770a3293fd7c95a1187d58/specs/src/core/basis.lumen.md#s6
[list]: https://github.com/gastownhall/bdp/blob/a1166c252a21650be3770a3293fd7c95a1187d58/specs/src/core/basis.lumen.md#s4-3
[patch]: https://github.com/gastownhall/bdp/blob/a1166c252a21650be3770a3293fd7c95a1187d58/specs/src/core/basis.lumen.md?plain=1#L1230-L1236
[provenance]: https://github.com/gastownhall/bdp/blob/a1166c252a21650be3770a3293fd7c95a1187d58/specs/src/core/basis.lumen.md?plain=1#L365-L373
[store]: ../src/adapters/typegraph.ts
[outcomes]: https://github.com/gastownhall/bdp/issues/638#issuecomment-7721835198
[after]: https://github.com/gastownhall/bdp/pull/952#issuecomment-7709086963
[restore]: https://github.com/gastownhall/bdp/issues/744#issuecomment-7666022454
[pins]: https://github.com/gastownhall/bdp/pull/944#issuecomment-7709089792
[schema]: https://github.com/gastownhall/bdp/issues/718#issuecomment-7543876811
[cors]: https://github.com/gastownhall/bdp/issues/955#issuecomment-7721815258
[rc7]: https://github.com/gastownhall/bdp/tree/43475b417381fc9e4399648bdc156c4fb0855b20
