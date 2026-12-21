# BDP Core review for the standards team

15 December 2026 · [Core 0.2.3 at 334454a4][core] · [TypeGraph provider][provider]

> **Status, 21 December 2026.** Most of this review has been adopted. It is kept as the record of what we recommended at
> `334454a4`; section numbers and links refer to that pin. Current items are in
> [upstream-feedback.md](./upstream-feedback.md#open-upstream-items).
>
> | Recommendation | Outcome at [`43475b41`][rc7] |
> | --- | --- |
> | 1. Say what a paged read preserves | Adopted. `list` is a live walk, revisions keep the opening snapshot, and commits end with `lastInTransaction`. |
> | 2. Separate revision from validator | Adopted. Protocol §3.7 says an ETag is neither a pin nor a write guard. The PUT status questions are moot. |
> | 2. Refuse a full replacement built from a partial read | Partly. Core says a projected result "cannot establish the full replacement state", but a service can't detect one. |
> | 3. Revive a retired pair | Adopted through `upsert` with `ifAbsent`. In the RC7 drafts a relationship is a value inside its owner, with no ID of its own. |
> | 3. Archive manifest and pins on restore | Adopted. |
> | 4. Safe retry | Adopted, except deletes on reusable IDs: a delayed first delete can still remove an identical recreated resource. |
> | 5. Distinct wire versions | Adopted. The descriptor names the candidate, `0.2.3-rc.7.0`. |
> | 5. Published schema | Adopted as the [public bundle][bundle], a release gate. |

**Keep the common resource model. Give clients a small set of guarantees they can request and test independently.**
Hold the wire freeze until three ordinary workflows have portable answers. Can I edit an issue safely after a partial
read? Can I remove and then restore a dependency? Can I retry a write without guessing?

Since the first version of this review, #952 retired channels and resumes reads at their own URL. The changefeed
requirement now binds only a scope that offers `changes`. #946 and #948 closed as superseded. Those recommendations are
removed. What follows is still open at the pin.

The strongest parts of BDP are the explicit scope models, the closed envelope around an opaque body, a relationship
with its own identity, and the rule that a no-op produces neither a revision nor an event. Keep them. In TypeGraph a
single [stored revision](../src/adapters/typegraph/revision.ts) supplies a pinned read, history and a change event.
Avoid requiring other providers to use that storage model.

## Decisions for the next candidate

| Decision | Recommendation | What a client can rely on |
| --- | --- | --- |
| Paged read consistency | Let a scope advertise live paging or a preserved cut, per read. | A catalog without revisions can offer paging honestly. |
| Representation validators | Separate the stored revision from the HTTP validator, as Basis §§1.3 and 3.7 do. | Closing a blocker revalidates a cached issue view without a fictional edit. |
| Edge re-addition ([#956][revive]) | Let a package add atomically revive a retired pair. | Remove then re-add of a dependency works on a permanent scope. |
| Faithful restore ([#944][restore]) | Require an archive manifest and a rule for pinned references. | A reader can tell before writing whether the destination can preserve the graph. |
| Retry ([#638][taxonomy]) | Settle key conflict, replay window and a result-unavailable signal together. | One durable effect per key, and a clear answer when the result is gone. |
| Compatibility | Give incompatible drafts distinct wire versions. | Discovery suffices to choose a client without a table of Git commits. |

Observations marked **observed** came from the built provider's Fetch handler with disposable local SQLite stores.

## 1. Say what a paged read preserves

`req:enumerate-continuation` requires every continuation to preserve the cut of its first page. A versioned store can
do this cheaply by reading at a recorded revision. A read-only adapter over an existing unversioned collection cannot:
the [graph scope](../src/adapters/graph-scope.ts) pages current state by identity, so a member inserted past the
cursor appears on a later page. It is honest live browsing, but the text gives it no name.

| Promise | Required observation |
| --- | --- |
| Live browsing | Every page satisfies the query when read. Intervening writes may change membership. No completeness claim across pages. |
| Repeatable traversal | Redelivering a position gives the same result until expiry. A provider may spool results as it goes. |
| Snapshot | All members, values and ordering reflect one committed state, including data on pages never visited before. |

Make live browsing cheap and advertise the stronger modes. Reject an unavailable requested guarantee before the first
page.

The same question arises at commit boundaries on `/-/changes`. A `limit` can split one commit's events across reads,
and `ChangeEnvelope` carries a `transaction` but no count or end marker. A consumer cannot know it has the last event of
a commit, so it cannot safely advance a checkpoint mid-commit. Define contiguous commit groups with an end marker or a
count. This provider's commits each touch one resource, so it cannot exercise the case; package writes will. Raised as
[#967](https://github.com/gastownhall/bdp/issues/967).

## 2. Separate the stored revision from the representation a client sees

Core §1.8 makes computed properties revision-transparent. The [Issue package][issue] makes `isBlocked` and
`blockedByCount` computed. Core D.6 assigns the resource revision to the strong HTTP ETag.

1. A depends on open B. Read A, with `isBlocked: true`, at revision R.
2. Close B. Neither A's authored state nor its revision changes.
3. Revalidate A. The body now says `isBlocked: false`. Reusing R as the validator can return a stale 304.

A strong validator must change when observable representation data changes
([RFC 9110 §8.8.1](https://www.rfc-editor.org/rfc/rfc9110.html#section-8.8.1)). The Basis draft in [#951][basis]
already separates them. Bring the same rule into Core: keep `rev` as the stored-state pin, let HTTP validators describe
the selected representation, and offer an explicit revision guard independent of ETag. The provider's
[Cloudflare experience](./upstream-feedback.md#packaged-provider-http-checks) shows how even compression can separate
the two identities.

Fix three HTTP bindings at the same time. All three current outcomes were **observed** on SQLite.

| Request | Current binding and provider | Proposed binding |
| --- | --- | --- |
| PUT creates a previously absent resource | 200 | [201 Created][put-http] |
| PUT adds provenance and normalizes the submitted representation | Sends a strong ETag | [Omit the validator after transformation][put-http]. Return the revision in the body. |
| PUT with `If-None-Match: *` against a live resource | 409 | [412 Precondition Failed][conditional-http]. Keep 409 `identity-taken` for a create collision. |

**A valid revision guard cannot make a partial replacement safe.** **Observed:** create a body
`{"title":"a","state":"open"}`, read `a?include=/body/title`, and PUT that result back with the correct `If-Match`.
The request succeeds, advances the revision and removes `state`. Mark projected results so a full PUT refuses them, as
import already refuses a projected archive, and preserve the complete type identity on projected reads.

## 3. Make graph identity work through deletion and restore

Core `rel-unique-natural-key` gives a unique edge one deterministic ID for the declaring type and endpoints. The
[Issue package][issue] puts uniqueness on the abstract Dependency and prescribes remove and re-add to change the
concrete type, so Blocks(A, B) and Related(A, B) share an ID. Deleting Blocks spends it on a permanent scope, and
creating Related conflicts. **Observed** on plain resources: create → delete → create gave 201 → 200 → 409.

Let a package's add atomically revive a retired pair while refusing a live one, keep old pins resolving, and recheck
cycle and endpoint constraints on revival ([#956][revive]). If the guarantee stays, publish cross-language ID test
vectors.

A backup must say what it contains before the first write ([#944][restore]). A scope with one resource written once
produces identical current-state and history files, and `ExportBegin` does not distinguish them. Require a manifest
with current versus history, completeness and the cut. For faithful same-scope restore, preserve the resolution of
existing pins or refuse the mode: if B pins A at r1 and the target mints r9, fixing A's `previousRevision` chain still
leaves B pointing at r1.

## 4. Define what a caller can safely retry

The [#638 design review][taxonomy] now carries most of this: a key reused for different arguments is a conflict before
dispatch, a lost create reply recovers the original pinned reference, and changing `Accept` cannot authorize another
effect. **Observed:** this provider returns the first resource when one key creates A and then B, which that review
would make a `409`.

Two cases are not in it yet:

- **DELETE on reusable IDs.** Delete A, lose the reply, recreate an identical A. A content precondition still matches,
  so a retry deletes the new A. Require an incarnation token or a replayable delete for a safe-retry claim.
- **A durable close for streamed calls.** If `CallEnter` and `CallLeave` survive, require `callId` on both and record
  one close when execution settles, even after the reader leaves.

## 5. Make compatibility measurable

`/-/list` became `/-/enumerate`, and channels came and went, all under version `0.2.3`; issue titles now say "RC5"
and "RC6", but the wire does not. Assign an immutable wire version to each incompatible candidate and keep the Git
commit for diagnostics. Pin Core types to an immutable published schema release. An unsupported client should stop
before its first mutation.

Validate actual response bytes against the published schema in conformance, with empty, exactly full and overflow
pages. A one-page fixture once hid a shape defect in this provider that local types agreed with.

[core]: https://github.com/gastownhall/bdp/blob/334454a4fbece71f7b3c6ec14532acecd91de4b7/specs/generated/core.md
[provider]: https://github.com/nicia-ai/typegraph-bdp
[revive]: https://github.com/gastownhall/bdp/issues/956
[restore]: https://github.com/gastownhall/bdp/pull/944
[taxonomy]: https://github.com/gastownhall/bdp/issues/638#issuecomment-7721835198
[basis]: https://github.com/gastownhall/bdp/pull/951
[issue]: https://github.com/gastownhall/bdp/blob/334454a4fbece71f7b3c6ec14532acecd91de4b7/specs/src/packages/issue/issue.lumen.md
[put-http]: https://www.rfc-editor.org/rfc/rfc9110.html#section-9.3.4
[conditional-http]: https://www.rfc-editor.org/rfc/rfc9110.html#section-13.1.2
[rc7]: https://github.com/gastownhall/bdp/tree/43475b417381fc9e4399648bdc156c4fb0855b20
[bundle]: https://github.com/gastownhall/bdp/tree/43475b41/specs/generated/combined
