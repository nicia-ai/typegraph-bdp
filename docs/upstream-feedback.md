# BDP upstream analysis and feedback

This provider implements Beads Protocol `0.2.3-rc.7.0` at
[`dc7cbc32`](https://github.com/gastownhall/bdp/tree/dc7cbc3238adb678e2677e87ba95629de08aa5bf) (profile
`rc7-model-experiment`), locked in [bdp-pin.json](../conformance/bdp-pin.json). On December 22, 2026 that was the latest
commit on upstream `main`. Every file we pin is unchanged since candidate 0 was stamped.

This is the one place for what we think of the contract, what we have asked for and what came back. Earlier reviews of
the draft and of the Basis split are in Git history.

On December 22 the maintainer ruled on most of the candidate 0 questions. The rulings are for its successor: they are
drafts, and the stamped candidate does not change. We follow a ruling now where the pinned text leaves the matter open,
and wait for the merge where it changes the wire.

## Rulings this provider follows

| Ruling | What this provider does |
| --- | --- |
| [#1159](https://github.com/gastownhall/bdp/issues/1159) Status of a scheduling cycle | `400 validation-failed` when the input alone makes it, which for one write is a link to itself. `409 referential-integrity` when it needs a stored link. An import reports a conflict. |
| [#1164](https://github.com/gastownhall/bdp/issues/1164) One ID twice in a current-state file | `400 invalid-parameter` naming both positions, under every policy and in a preview |
| [#1166](https://github.com/gastownhall/bdp/issues/1166) Restoring a claimed Issue | Keeps the assignee and status and drops the lease. We had argued for keeping it. A record that would replace an issue under an active claim is a conflict. |
| [#1148](https://github.com/gastownhall/bdp/issues/1148) Restoring Comments | Keeps the author. A current-state export lists resources in the order they were created, so an edited comment keeps its place. |
| [#1153](https://github.com/gastownhall/bdp/issues/1153) Computed properties and references in a file | Ignores and recomputes them. Judges references against the state the whole file leaves, in any order. |
| [#1152](https://github.com/gastownhall/bdp/issues/1152) `imported` | `created + updated + unchanged` |
| [#1171](https://github.com/gastownhall/bdp/issues/1171) A reopen reason | Kept in the provenance metadata as `issue.reopenReason`. A caller whose metadata gives another is refused. |
| [#1144](https://github.com/gastownhall/bdp/issues/1144) Caller provenance | Keeps principals, `message` and `metadata`, and marks principals `writer-supplied` |
| [#1169](https://github.com/gastownhall/bdp/issues/1169), [#1179](https://github.com/gastownhall/bdp/issues/1179) Markdown for informal types and pinned tombstones | The default for both, as front matter alone |
| [#1178](https://github.com/gastownhall/bdp/issues/1178) A `calledBy` or `causedBy` that is no string | `400 malformed-request` |
| [#1175](https://github.com/gastownhall/bdp/issues/1175) Large pages, dates | An oversized `pageSize` is clamped. Timestamps compare as strings. |

A restored assignment has no lease, so `reclaimIssues` never frees it. Someone has to release it by naming the assignee.

## Rulings that wait for the successor

Each changes a published schema or the wire, so serving it now would break candidate 0.

| Draft | What will change here |
| --- | --- |
| [#1185](https://github.com/gastownhall/bdp/pull/1185) | `basis` becomes `intrinsics`. A `pages` capability gives the largest page and how long a link lasts. Paged Calls carry reply metadata in headers. |
| [#1190](https://github.com/gastownhall/bdp/pull/1190) | `scope.provenance` is declared, and provenance gains `creation`. `createdBy` and `updatedAt` become optional, so our empty `createdBy` goes away. A graph scope will have to declare no provenance and refuse a caller's. |
| [#1193](https://github.com/gastownhall/bdp/pull/1193) | A claim with no single actor fails with `actor-required`. We refuse with `400 invalid-parameter`. |
| [#1181](https://github.com/gastownhall/bdp/pull/1181) | Markdown front matter lifts body properties to the top and puts the envelope under `$bdp`. |
| [#1187](https://github.com/gastownhall/bdp/pull/1187) | A GET carries undeclared metadata in one `BDP-Request-Metadata` header. |
| [#1173](https://github.com/gastownhall/bdp/pull/1173) | Identity and query rules for informal types. Not ruled on yet. |

## Questions still open upstream

| Question | What this provider does | Our view |
| --- | --- | --- |
| [#1159](https://github.com/gastownhall/bdp/issues/1159) A Core edit closing an issue that open work blocks | `400 validation-failed`, retry `never` | The ruling covers cycles alone. Our `never` misleads, since closing the blocker makes the request valid. |
| [#1160](https://github.com/gastownhall/bdp/issues/1160) Array indexes in `omit` after `include` | Resolves `omit` against the included, compacted array, giving `[1,3,4]` for the issue's example | Resolve both against the original resource, as proposed. We will change when it is ruled. |
| [#1139](https://github.com/gastownhall/bdp/issues/1139) `forget` on an unversioned scope | Not installed there. On a versioned scope it returns the tombstone's revision. | It should wrap Core delete. That also gives it `cascade`: a Memory with a label or comment cannot be forgotten, and we refuse with `referential-integrity`. |
| [#1163](https://github.com/gastownhall/bdp/issues/1163) Issue's integer bounds in the reflected schema | Serves `minimum` and `maximum` as constraints of the type | The bundle should too. |

## Our open issues

| Issue | Ask |
| --- | --- |
| [#1168](https://github.com/gastownhall/bdp/issues/1168) Consent for a previewed delete | A guard that refuses a `cascade` delete whose affected set changed since the preview. No reply yet. |
| [#1170](https://github.com/gastownhall/bdp/issues/1170) List on a scope that can only read by ID | Make List an advertised intrinsic. It is all that keeps the Nicia gateway from conforming. No reply yet. |
| [#1171](https://github.com/gastownhall/bdp/issues/1171) Small gaps found while implementing RC7 | Ten small ones, of which the reopen reason is settled. |

What this provider does meanwhile about the rest of [#1171](https://github.com/gastownhall/bdp/issues/1171):

- **`getContext` and `getStats` do not say what they hold.** They answer with the reserved IDs `sys/issue/context` and
  `sys/issue/stats`, which name no resource.
- **The lease length is not advertised.** It is 30 minutes.
- **Indefinite deferral has no stored form.** The status becomes `deferred`.
- **A stored dependency's `kind` is missing from `issue.yaml`.** Served as the prose requires.
- **The package YAML has no form for `JsonType`.** A graph scope widens a Zod kind that needs `allOf`, `not` or
  `prefixItems`, so its `bead-schema-native` outcome stays partial.
- **Search's `select` has no valid result shape.** Refused with `400`.
- **Graph depth is both a fault and a refusal.** Refused before dispatch with a bare `400`, as `stdlib-faults` says.

## Asked for and not adopted

We are not pursuing these, and record them because they still limit a client:

- **An incarnation guard for reusable IDs.** A delayed first delete can remove an identical resource created since.
- **Retired IDs in a current-state export.** §6.2 leaves them out, so a store restored from one can hand out a retired
  ID again. Only a history export preserves them.
- **Refusing a full replacement built from a partial read.** Core warns that a projected result cannot establish the
  full state, but the service cannot detect one. Clients should merge or guard.

## Settled

Upstream closed every thread we had open between December 17 and 21.

| Item | Answer |
| --- | --- |
| Call outcomes, replay and signature changes ([#638](https://github.com/gastownhall/bdp/issues/638), [#681](https://github.com/gastownhall/bdp/issues/681)) | Conflicting key reuse is a bare `400`. Keys last at least seven days, and are looked up before the new signature is checked. A committed result that can't be returned is `503 committed-result-unavailable`. |
| Commit boundaries ([#967](https://github.com/gastownhall/bdp/issues/967)) | A commit's events are contiguous and the last carries `lastInTransaction: true`. |
| What a paged read preserves | `list` is a live walk. Revisions keep the opening snapshot. |
| Revision and HTTP validator | Separate. An ETag is neither a pin nor a write guard. |
| Revival ([#956](https://github.com/gastownhall/bdp/issues/956)) | Keeps the original `createdAt`. `ifAbsent` with `upsert` creates or revives and never overwrites. |
| CORS headers ([#955](https://github.com/gastownhall/bdp/issues/955)) | Expose `Allow` and `Retry-After`. |
| History exports and pins ([#944](https://github.com/gastownhall/bdp/pull/944)) | `ExportBegin.history` names the mode, and a faithful restore keeps revision tokens, pins and tombstones. |
| Invocation frames | Optional. Both carry `callId`, and the frame closes on settlement even if the reader left. |
| Open discovery on a multi-scope host | Only the root must be public. |
| Computed members in the schema ([#718](https://github.com/gastownhall/bdp/issues/718)) | Separate schemas for read, create, replace and merge. |
| Distinct wire versions ([#1114](https://github.com/gastownhall/bdp/issues/1114)) | The descriptor names the candidate, `0.2.3-rc.7.0`. |
| Installable domain packages ([#1115](https://github.com/gastownhall/bdp/issues/1115)) | Annotation, Issue and Memory are published as YAML in one bundle with Set 1. |
| `stream<T>` at installation | A stream is its items alone and may stay open. |

## On our side

- Nicia offers Show alone, which §7.1 does not allow (see above).
- Nothing evaluates Model's `BeadExpression` and `GraphExpression` trees; Stdlib query keeps its own encoding, and no
  Set 1 operation accepts an expression.
- Who a caller is comes from the provenance it sends. No scope here ties a token to a principal, so claims and comment
  authorship guard against mistakes and not against a caller who lies.
- A failure of the PostgreSQL store during a Call answers a fault Reply with `upstream-failure`, on the reading that a
  storage server is another service under `upstream-outcome`. A failure of the process itself stays a bare `500`.

## For TypeGraph

A graph scope could offer more if TypeGraph had public APIs for these:

- **Listing a record's versions, and commits in order.** Without them a graph scope cannot be versioned or offer
  revisions and a change log.
- **Reviving a soft-deleted edge.** `create` revives a deleted node but refuses a deleted edge's key.

## Pinned source and automated evidence

`pnpm check:bdp` verifies every vendored artifact by Git blob ID and SHA-256, and refuses a file the pin does not list.
It then checks that the published package bundle agrees with its manifest, with the pinned sources and with itself:
digests, operation names and authorities, schema references and Problem codes. The ledger holds one entry for each
requirement heading in the pinned sources, 212 in all.
[Obligation ledger](../conformance/obligations.json)

Each ledger entry assesses one clause once, against the checks registered as its evidence. The gate derives the
outcome for every implementation from that assessment:

- An implementation whose profile does not meet the entry's requirements is `not-applicable`, and so is every
  implementation for a clause that binds only clients or authors. A requirement names a scope trait
  (`scope.revisionModel=versioned`), an intrinsic or one of its features (`basis:changes.sse`), or an operation the
  scope lists (`operation:core/create`).
- Otherwise the outcome keeps the assessment, narrowed to the checks that run on that implementation. It is a
  `gap` when none of them runs there, and `partial` when an engine limit stops one of them.
- An exception records what one implementation's checks leave unverified. It cannot claim more than those checks
  support, and the gate rejects one that does.

Every `gap` and `partial` entry says what is missing. A profile records the capabilities and operations its
implementation serves, which the suite compares with the live documents.
[Implementation profiles](../conformance/implementations.json)

Most evidence is one shared HTTP conformance suite. It runs every case that an implementation's profile admits against
SQLite, PGlite, PostgreSQL, the Cloudflare Durable Object, the Nicia gateway and the graph scope. The Nicia gateway's
upstream answers come from Brain response fixtures, the graph scope serves a writable SQLite graph, and the Durable Object
runs in a local workerd. The rest is storage, trace and adapter tests for the implementations they name. The gate
rejects:

- unregistered evidence, and a registered check that witnesses no pinned clause, unless it names the line of a pinned
  rule outside every requirement heading, such as the `405` with `Allow` rule;
- a requirement that the pinned contract does not publish;
- evidence that runs on no implementation the clause binds;
- stale exceptions;
- a registered check that Vitest does not collect exactly once on each implementation it runs on;
- a suite case that the registry does not name.

[Evidence registry](../conformance/evidence.json)

The independently runnable read probe writes nothing, so it can run against any deployment. Its report identifies
passed, failed and skipped observations. An optional fixture path is relative to the scope, with segments
URL-escaped. Set `BDP_PROBE_TOKEN` for authentication. [Read probe](../scripts/probe-bdp-core.mjs)

## Packaged provider HTTP checks

On December 20, 2026, the RC7 read probe ran in process through the Fetch handler against an in-memory SQLite
provider, and all eight observations passed.

On December 3, 2026 the deployed Cloudflare Worker passed the read probe over the public internet after one fix. The
first run failed the point-read ETag check: Cloudflare compressed the reply and weakened its ETag to `W/"…"`, which no
longer matched the quoted revision and could never satisfy a strong `If-Match`. The Worker now marks every reply
`Cache-Control: no-transform`, so the edge leaves the body and ETag as the handler wrote them.
