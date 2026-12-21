# BDP upstream analysis and feedback

This provider implements Beads Protocol `0.2.3-rc.7.0` at
[`43475b41`](https://github.com/gastownhall/bdp/tree/43475b417381fc9e4399648bdc156c4fb0855b20) (profile
`rc7-model-experiment`), locked in [bdp-pin.json](../conformance/bdp-pin.json). On December 21, 2026 that was still the
latest commit on upstream `main`.

This is the one place for what we think of the contract, what we have asked for and what came back. Earlier reviews of
the draft and of the Basis split are in Git history. Nothing under [Ready to send](#ready-to-send) has been posted.

Upstream published RC7 candidate 0 on December 21 and opened a round of issues against it. We have no thread of our
own open. Fifty issues are open in all. The table below covers the ones that touch what we serve. Beads Common, the
subject of [#1157](https://github.com/gastownhall/bdp/issues/1157) and
[#1161](https://github.com/gastownhall/bdp/issues/1161), is a separate draft for Beads 1.5 that the published bundle
leaves out.

## Open upstream questions we have evidence on

Each was reproduced on December 21, 2026 against this provider on SQLite. Upstream compares two other providers, so a
third answer helps to settle each one.

| Question | What this provider does | Our view |
| --- | --- | --- |
| [#1159](https://github.com/gastownhall/bdp/issues/1159) Status for a Core edit that makes a scheduling cycle | `409 referential-integrity`, retry `after-state-change`. The others answer `412` and `400 invalid-parameter`. | Keep `412` for declared guards and name one code in Issue. |
| [#1159](https://github.com/gastownhall/bdp/issues/1159) Closing an issue that open work blocks | `400 validation-failed`, retry `never` | `issue-close-transition` names this code for an invalid stored result. It should say whether that covers a refused close, and the retry advice, since closing the blocker makes it valid. |
| [#1142](https://github.com/gastownhall/bdp/issues/1142) `createdBy` with no principal, or several | Empty with none, the first listed with several | Make it optional. An empty string is our stopgap for a required member. |
| [#1142](https://github.com/gastownhall/bdp/issues/1142) `createdBy` after an import | Empty. The source provenance is kept in `bdp.import.source`. | Say whether the source's creator may be shown. |
| [#1144](https://github.com/gastownhall/bdp/issues/1144) Keeping the caller's provenance | Keeps principals, `message` and `metadata`, and marks principals `writer-supplied` | Require it, or have the service refuse what it will not keep. |
| [#1148](https://github.com/gastownhall/bdp/issues/1148) Importing a Comment's `author` | Accepts the stored value | Accept it. A current-state file that cannot restore its own comments is not a backup. |
| [#1166](https://github.com/gastownhall/bdp/issues/1166) Importing a claimed Issue | Accepts it with its assignee, heartbeat and lease expiry | Keep them. The deadline is absolute, so a stale lease lapses on its own. |
| [#1153](https://github.com/gastownhall/bdp/issues/1153) Computed properties in a current-state file | The export carries them. The import ignores and recomputes them. | Specify that. |
| [#1152](https://github.com/gastownhall/bdp/issues/1152) Whether `imported` counts unchanged records | It does: a replay of three reports `imported` 3 and `unchanged` 3 | Count accepted records and leave out skips. |
| [#1164](https://github.com/gastownhall/bdp/issues/1164) One ID twice in a current-state file | The second is a conflict: nothing is imported by default, and `conflict=skip` keeps the first | Either rule works. A refusal is simpler for readers. |
| [#1160](https://github.com/gastownhall/bdp/issues/1160) Array indexes in `omit` after `include` | Resolves `omit` against the included, compacted array, giving `[1,3,4]` for the issue's example | Resolve both against the original resource, as proposed. We will change when it is ruled. |
| [#1139](https://github.com/gastownhall/bdp/issues/1139) `forget` on an unversioned scope | Not installed there. On a versioned scope it returns the tombstone's revision. | Agree that it should wrap Core delete. That also gives it `cascade`, which it lacks: a Memory with a label or comment cannot be forgotten, and we refuse with `referential-integrity`. |
| [#1163](https://github.com/gastownhall/bdp/issues/1163) Issue's integer bounds in the reflected schema | Serves `minimum` and `maximum` as constraints of the type | Agree that the bundle should too. |

## Ready to send

### New issue: consent for a previewed delete

Reopens our [#951 comment](https://github.com/gastownhall/bdp/pull/951#discussion_r4934720550), which got no reply
before the merge. Annotation now makes it concrete and marks consent as still under review.
[#1154](https://github.com/gastownhall/bdp/issues/1154) is about the CLI default for a preview and does not cover it.

> **Core delete: let a caller refuse a delete whose affected set grew after the preview**
>
> 1. Preview deleting issue A at r7. `affected` lists A and one Comment.
> 2. Someone adds a second Comment. It has its own identity, so A stays at r7.
> 3. Delete A with `cascade: true` and `ifRevision: r7`. Both Comments are retired, and the caller never saw the second.
>
> `write-preview` says execution recomputes the set and a preview confers no reservation. That is right for a caller who
> means "whatever depends on A". A person confirming a list has no way to say "only these".
>
> Could `DeleteResult` carry an optional opaque token for the previewed set, accepted by `delete` as a guard? A
> changed set would fail with `precondition-failed` and delete nothing. Like the other guards, a service could decline
> it in `DeleteLimits`.

### New issue: Markdown for an informal type

> **Show: is a resource with an informal type covered by Markdown Projection?**
>
> `show-media` offers Markdown for a resource "covered by Model Markdown Projection", and renders with "the installed
> type's presentation metadata". A resource with an informal type has no installed type. Should `GET /{id}` without
> `Accept` return Markdown with every property in front matter, or is the resource outside the rule and served as JSON?

### New issue: List on a scope that can only read by ID

> **Protocol §7.1: may a point-read gateway omit List?**
>
> §7.1 requires `list` of every HTTP scope. A gateway whose upstream can fetch a record by ID but cannot walk them all
> can offer Show, capabilities and both indexes, and nothing that `list` would honestly answer. Could `list` be
> advertised like the other intrinsics, or is such a gateway not a BDP scope?

This repeats a request on [#951](https://github.com/gastownhall/bdp/pull/951) that merged without a reply. It is what
keeps the Nicia gateway from conforming.

### New issue: gaps found while implementing RC7

None of these has an upstream issue. They are small enough for one.

In the published bundle:

- **Change events carry an undeclared `kind`.** The schemas of `core.Created`, `core.Updated` and `core.Deleted` have a
  `kind` constant that their Lumen source and `core.yaml` do not declare.
- **A stored dependency's `kind` is only in prose.** The YAML declares no such property, so a schema built from it alone
  refuses every stored dependency.
- **`model.Bead` is closed in the YAML and open in prose.** Model says a Bead "has an open record body".
- **`model.AbsoluteUri` is constrained only in the bundle.** Its `pattern` is in `set1.schema.json` and nowhere in the
  sources.

In Core, Model and Stdlib:

- **Search's `select` has no valid result shape.** A selected hit no longer matches the declared `SearchHit`.
- **"Overlay lookup" is undefined.** Core's `alias-single-hop` names it, and nothing else in the pinned sources does.
- **Graph depth: fault or refusal?** `graph-depth-bound` says a deep request "faults". `stdlib-faults` refuses it before
  dispatch with a bare `400`, which this provider follows.
- **No declaration form for arbitrary JSON Schema.** A graph scope's Zod kinds can need `allOf`, `not` or
  `prefixItems`, which no `BeadSchema` arm or distribution declaration expresses. Model forbids widening to `Any`, so
  the graph scope's `bead-schema-native` outcome stays partial.

In Issue:

- **`reopenIssue` has nowhere to put its reason.** This provider records it in the revision's provenance metadata as
  `bdp.issue.reopenReason`.
- **`getContext` and `getStats` return `rep<any>` without saying what they hold.** Neither the body nor the ID is
  specified. This provider uses the reserved IDs `sys/issue/context` and `sys/issue/stats`, which name no resource.
- **The lease length is unspecified.** Nothing advertises it before a claim, so a worker can plan its heartbeats only
  from `leaseExpiresAt`. This provider grants 30 minutes.
- **Indefinite deferral has no stored form.** `deferIssue` without `until` leaves `deferUntil` with nothing to hold.
  This provider sets the status to `deferred`.
- **A claim by nobody.** A claim needs an actor, but a Call may name no principal. This provider refuses the claim.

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
