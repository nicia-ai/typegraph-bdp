# BDP draft implementation findings

This provider implements Beads Protocol `0.2.3-rc.7.0` at
[`43475b41`](https://github.com/gastownhall/bdp/tree/43475b417381fc9e4399648bdc156c4fb0855b20) (profile
`rc7-model-experiment`). Its routes, discovery and capabilities serve that contract, and the obligation ledger
assesses the provider against it.

[Source lock](../conformance/bdp-pin.json). Earlier pins are recorded in this file's Git history.

## Open upstream items

Reviewed against upstream `main` on December 21, 2026, when its latest commit was the pin.

### Settled

Upstream closed every thread we had open between December 17 and 21. These are the answers, with what they mean here.

| Item | Answer in the new contract |
| --- | --- |
| Call outcomes and replay ([#638](https://github.com/gastownhall/bdp/issues/638), [#681](https://github.com/gastownhall/bdp/issues/681)) | Conflicting key reuse is a bare `400`. Keys last at least seven days. A committed result that can't be returned is `503 committed-result-unavailable`. |
| Retry after a signature change ([#638](https://github.com/gastownhall/bdp/issues/638)) | Adopted as we asked: look up the key before validating against the new signature. |
| Commit boundaries ([#967](https://github.com/gastownhall/bdp/issues/967)) | Adopted: a commit's events are contiguous and the last one carries `lastInTransaction: true`. |
| Revival ([#956](https://github.com/gastownhall/bdp/issues/956)) | Adopted: revival keeps the original `createdAt`, and `ifAbsent` with `upsert` creates or revives but never overwrites. |
| CORS headers ([#955](https://github.com/gastownhall/bdp/issues/955)) | Adopted: expose `Allow` and `Retry-After`. Upstream ran the browser test. |
| History exports and pins ([#944](https://github.com/gastownhall/bdp/pull/944)) | Adopted: `ExportBegin.history` names the mode, and a faithful restore keeps revision tokens, pins and tombstones. |
| `CallLeave` settlement | Adopted: both frames carry `callId`, and the frame closes on settlement even if the reader left. Frames are now optional. |
| Open discovery on a multi-scope host | Only the root must be public. Capabilities and the indexes may require a token. |
| Computed members in the schema ([#718](https://github.com/gastownhall/bdp/issues/718)) | Fixed with separate schemas for read, create, replace and merge. |
| `enumerate`: the cut on an unversioned scope, and `after` alone | Moot. `enumerate` is gone and `list` is a live walk. |
| `BDP-Cause` in `Vary` | Moot. The header is gone. |
| One version for RC6 and RC7 ([#1114](https://github.com/gastownhall/bdp/issues/1114)) | Fixed: the descriptor names the candidate, `0.2.3-rc.7.0`. |
| Installable domain packages ([#1115](https://github.com/gastownhall/bdp/issues/1115)) | Adopted: Annotation, Issue and Memory are published as YAML in one bundle with Set 1. |
| `stream<T>` at installation | Answered: a stream is its items alone and may stay open. This provider installs and serves one. |
| OpenAPI agreement | Moot for us. The link is optional and we will drop it. |

### Decided against us

- **`list` in the minimum.** Protocol §7.1 now requires the root, capabilities, both indexes, `show` and `list` of every
  HTTP scope. Our request on [#951](https://github.com/gastownhall/bdp/pull/951) to make `list` optional got no reply
  before it merged. Nicia meets everything except `list`.

### Open, awaiting upstream

- **Guarding a delete preview** ([#951](https://github.com/gastownhall/bdp/pull/951#discussion_r4934720550)). A
  dependent added between preview and a `cascade` delete is deleted though the caller never saw it. Core says a preview
  "confers no rights or reservation" and has no plan token. No reply, and the pull request has merged, so a new issue
  is needed to reopen it. Annotation makes it concrete, since deleting a target retires its Comments, and marks
  consent as still under review.

### Not yet raised

- **Markdown for an informal type.** Show defaults to Markdown for resources "covered by Model Markdown Projection",
  which reads its selectors from an installed type. Is a resource whose type is informal covered?

This and the delete-preview question are drafted in [bdp-feedback-drafts.md](./bdp-feedback-drafts.md).

### Not yet raised: found while implementing RC7

- **Change events lack `kind` in the YAML.** The `core.Created`, `core.Updated` and `core.Deleted` members of the
  published bundle carry a `kind` constant that their Lumen source and `core.yaml` do not declare.
- **`model.Bead` is closed in the YAML and open in prose.** Model says a Bead "has an open record body".
- **`model.AbsoluteUri` is constrained only in the bundle.** Its `pattern` appears in `set1.schema.json` and nowhere in
  the sources.
- **Search's `select` has no valid result shape.** A selected hit no longer matches the declared `SearchHit`.
- **"Overlay lookup" is undefined.** Core's `alias-single-hop` names it, and nothing else in the pinned sources does.
- **Graph depth: fault or refusal?** `graph-depth-bound` says a deep request "faults"; `stdlib-faults` refuses it before
  dispatch with a bare `400`. This provider follows `stdlib-faults`.
- **`forget` cannot consent to a cascade.** A Memory with a label or comment can be deleted only with `cascade`, which
  `forget` has no parameter for. This provider refuses it with `referential-integrity`.
- **`reopenIssue` has nowhere to put its reason.** Issue declares no member for it. This provider records it in the
  revision's provenance metadata as `bdp.issue.reopenReason`.
- **`getContext` and `getStats` return `rep<any>` without saying what they hold.** Neither the body nor the ID is
  specified. This provider uses the reserved IDs `sys/issue/context` and `sys/issue/stats`, which name no resource.
- **The lease length is unspecified.** Nothing advertises it before a claim, so a worker can plan its heartbeats only
  from `leaseExpiresAt`. This provider grants 30 minutes.
- **Indefinite deferral has no stored form.** `deferIssue` without `until` leaves `deferUntil` with nothing to hold.
  This provider sets the status to `deferred`.
- **An unattributed Call.** `createdBy` is required, and a claim needs an actor, but a Call may name no principal. This
  provider leaves `createdBy` empty and refuses the claim.
- **The `kind` tag of a stored dependency is only in prose.** The YAML declares no such property, so a schema built from
  it alone refuses every stored dependency.
- **List on a point-read scope.** Protocol §7.1 requires List of every HTTP scope. A gateway like Nicia, whose upstream
  cannot walk every record, can only offer Show.
- **No declaration form for arbitrary JSON Schema.** A graph scope's Zod kinds can need `allOf`, `not` or
  `prefixItems`, which no `BeadSchema` arm or distribution declaration expresses. Model forbids widening to `Any`, so
  the graph scope's `bead-schema-native` outcome stays partial.

### On our side

- Nicia offers Show alone, which §7.1 does not allow (see above).
- Nothing evaluates Model's `BeadExpression` and `GraphExpression` trees; Stdlib query keeps its own encoding, and no
  Set 1 operation accepts an expression.
- Who a caller is comes from the provenance it sends. No scope here ties a token to a principal, so claims and comment
  authorship guard against mistakes and not against a caller who lies.
- A failure of the PostgreSQL store during a Call answers a fault Reply with `upstream-failure`, on the reading that a
  storage server is another service under `upstream-outcome`. A failure of the process itself stays a bare `500`.

### For TypeGraph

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
provider, and all eight observations passed. It has not yet run against a deployed RC7 scope.

On December 3, 2026 the deployed Cloudflare Worker passed the read probe over the public internet after one fix. The
first run failed the point-read ETag check: Cloudflare compressed the reply and weakened its ETag to `W/"…"`, which no
longer matched the quoted revision and could never satisfy a strong `If-Match`. The Worker now marks every reply
`Cache-Control: no-transform`, so the edge leaves the body and ETag as the handler wrote them.
