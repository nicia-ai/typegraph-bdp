# BDP upstream analysis and feedback

This provider implements Beads Protocol `0.2.3-rc.8.1.3` at
[`55ee8243`](https://github.com/gastownhall/bdp/tree/55ee8243499dbd1008488333eda929a7bad5044d) (profile
`rc7-model-experiment`, a name the bundle kept), locked in [bdp-pin.json](../conformance/bdp-pin.json). It speaks that
contract alone, and refuses a request that names another in `BDP-Version`.

On December 31, 2026 that commit was the head of upstream `main`. RC8.1.3 has no tag or release yet, and its
[playtest](https://github.com/gastownhall/bdp/issues/1483) is still open.

This is the one place for what we think of the contract, what we have asked for and what came back. Earlier reviews are
in Git history.

## Still open upstream

| Issue | State | What this provider does |
| --- | --- | --- |
| [#1139](https://github.com/gastownhall/bdp/issues/1139) `forget` on an unversioned scope | Ruled: a wrapper around Core delete, with its guards and cascade. Drafted for RC9 in [#1372](https://github.com/gastownhall/bdp/pull/1372) | Follows the pinned operation, which has no `cascade`: a Memory with a label or comment is refused with `referential-integrity`. Only versioned scopes install Memory. |
| [#1148](https://github.com/gastownhall/bdp/issues/1148) Restoring Comments | Ruled, open for conformance work | Keeps the author and the order comments were made in |
| [#1159](https://github.com/gastownhall/bdp/issues/1159) An edit that breaks scheduling | Ruled, open for conformance work | A cycle the input alone makes is `400 validation-failed`. One that needs a stored link, or a close that open work blocks, is `409 referential-integrity`. |
| [#1166](https://github.com/gastownhall/bdp/issues/1166) Restoring a claimed Issue | Restore is settled. How to free the restored assignment waits for RC9 | Keeps the assignee and status and drops the lease, so `reclaimIssues` never frees it. Someone has to release it by naming the assignee. |
| [#1171](https://github.com/gastownhall/bdp/issues/1171) Small gaps found while implementing RC7 | What remains is for RC9 | See below |

What this provider does meanwhile about the rest of [#1171](https://github.com/gastownhall/bdp/issues/1171):

- **`getContext` and `getStats` do not say what they hold.** They answer with the reserved IDs `sys/issue/context` and
  `sys/issue/stats`, which name no resource.
- **The lease length is not advertised.** It is 30 minutes.
- **Indefinite deferral has no stored form.** The status becomes `deferred`.
- **A reopen reason has no stored form.** It is kept in the provenance metadata as `issue.reopenReason`
  ([#1191](https://github.com/gastownhall/bdp/pull/1191) drafts this).
- **Search's `select` has no valid result shape.** Refused with `400`.

## Markdown presentation

[#1436](https://github.com/gastownhall/bdp/issues/1436) asks for useful Markdown for every ordinary finite result,
including any Call. The design is still open.

## What RC9 drafts would change here

None has merged, so none is implemented.

| Draft | Effect |
| --- | --- |
| [#1193](https://github.com/gastownhall/bdp/pull/1193) | A claim with no single actor fails with `actor-required`. We refuse with `400 invalid-parameter`. |
| [#1369](https://github.com/gastownhall/bdp/pull/1369), [#1412](https://github.com/gastownhall/bdp/pull/1412) | Issue close guards, lease recovery, and facts about the caller on List rows |
| [#1366](https://github.com/gastownhall/bdp/pull/1366), [#1373](https://github.com/gastownhall/bdp/pull/1373) | Generated contracts for Model, Stdlib search, Issue and Memory |
| [#1372](https://github.com/gastownhall/bdp/pull/1372) | `forget` takes on the Core delete contract |
| [#1411](https://github.com/gastownhall/bdp/pull/1411) | Write receipts for connected commands |

## Not raised upstream yet

- **Erasure has no rule.** [#12](https://github.com/gastownhall/bdp/issues/12) ruled that erasure must propagate and
  retention must not, and [#16](https://github.com/gastownhall/bdp/pull/16) merged that on August 31. Three questions
  stayed open: what a reader that missed the notice must stop serving, what keeps an old replica or import from
  bringing the content back, and what "erased" promises. The pinned contract has none of it. A log event must carry
  enough to replay, so content leaves the log only by losing a prefix or starting a new epoch. `resource-retired`
  means retired. We would ask for erasure as an optional capability.
- **A package cannot say why it refused a write.** A rule such as "this needs approval" belongs in a package, and we
  would rather it were a declared failure than a Problem code. Core's create, update and delete declare no failure
  type, and an implementation registered for a type must keep their signature, so a package cannot add one. We would
  ask for one failure type on those three that lists at least one violation: a code, a detail, and where they apply the
  path at fault, the operation to call next and the package's own data. The list need not be complete, nothing was
  written, and system failures stay Problems. A violation must never hint that a hidden resource is behind it. Until
  then the Nicia gateway answers `forbidden` and names `propose` in the detail, which a generic client cannot tell from
  a lack of permission. [#1477](https://github.com/gastownhall/bdp/issues/1477) holds the wider question of what a
  refusal can carry.
- **Reading your own write is not promised.** We found no rule that a read after a committed write must see it.
- **Nothing says when two installations have the same authority.** Different imports must give different authorities,
  but no rule makes the same definition with the same imports give the same one.
- **A data-only file cannot hold a resource typed by a registry.** §6.1 lists a requirement for each installed
  authority, and a media type such as `text/plain` has none. The text also mentions registry evidence, without saying
  how a file would carry it. We refuse the whole export with `409 referential-integrity`.
- **Whether an unenforced reference must still find its named type.** §6.3 asks for type-compatible targets. We require
  that where an ordinary write would, which is a relationship or a reference marked `enforce`.

## Types as resources

Reflection names most value types without giving them an address, so a client that wants an operation's full contract
has to parse package documents. We favor a resource for every declaration, with each use of a type a reference to it.
Nothing is specified yet, so nothing is implemented. Of our 64 operations, 60 use a named type and 49 need another
package's.

What we would want settled:

- **Identity stays beside the address.** Local IDs differ between scopes, so a use of a type needs its authority and
  member name as well as its reference.
- **Whether the references are pinned.** Unpinned, an old operation revision resolves to today's types. Pinned, a
  changed type gives a new revision to everything that uses it, and types that refer to each other need their
  revisions minted together.
- **How a body names its own parameter.** A use of a type can already carry arguments. A declaration also needs a list
  of parameters, and a schema form for each place one is used.
- **Plain reads are enough.** `graph` belongs to Stdlib, which a scope may leave out.
- **Whoever can read an operation can read every type it uses.**

Two things here would change. A descriptor's revision is a hash of its content, which a pinned cycle such as
`BeadSchema` cannot have, so a cycle would need one hash over all its members. And the catalog keeps each generic type
only as the uses made of it, not as its declaration.

## Asked for and not adopted

We are not pursuing these, and record them because they still limit a client:

- **An incarnation guard for reusable IDs.** A delayed first delete can remove an identical resource created since.
- **Retired IDs in a current-state export.** §6.2 leaves them out, so a store restored from one can hand out a retired
  ID again. Only a history export preserves them.
- **Refusing a full replacement built from a partial read.** Core warns that a projected result cannot establish the
  full state, but the service cannot detect one. Clients should merge or guard.
- **List as an optional intrinsic** ([#1170](https://github.com/gastownhall/bdp/issues/1170)). List stays mandatory,
  and the Nicia gateway now offers it.

## Settled

Upstream settled these between December 17 and 30.

| Item | Answer |
| --- | --- |
| Constraints a schema cannot spell ([#1401](https://github.com/gastownhall/bdp/issues/1401), [#1474](https://github.com/gastownhall/bdp/issues/1474)) | `JsonType` is gone. A record types its further members, a tuple has positions, and `never` admits nothing. What none of these can say is refused, never widened. |
| A List larger than a service can hold | A scope may advertise `maxResultSize`. A larger result is `422`, and every List can be read in windows by ID, so nothing is out of reach. |
| A Call at an address without one ([#1449](https://github.com/gastownhall/bdp/issues/1449)) | `404 resource-not-found`. A `405` always names a method. |
| The code for a retired resource ([#1475](https://github.com/gastownhall/bdp/issues/1475)) | `resource-retired`, so that nothing reads it as erasure. |
| The CLI's default author | Left out where `scope.provenance` is false. |
| Command paths ([#1456](https://github.com/gastownhall/bdp/issues/1456)) | A client derives them from the visible packages, and `bdp.cli.paths` is optional. We do not publish it. |
| Structured arguments in a GET Call ([#1443](https://github.com/gastownhall/bdp/issues/1443)) | `bdp-args` holds the one JSON object a `POST` would, and cannot be mixed with ordinary arguments. |
| Walking a list by ID ([#1444](https://github.com/gastownhall/bdp/issues/1444)) | Independent reads, each past the last ID returned, through `bdp-args` on Core List. Nothing holds across them. RC8.1.3 gives the mandatory List the same windows. |
| Moving data without its packages | `dataOnly=true` exports current data and names the packages it needs. Import detects the mode from the file, and refuses it whole unless the same packages are installed. |
| Caching and segmented import ([#1175](https://github.com/gastownhall/bdp/issues/1175)) | Closed. Its two checks on a deployment moved to [#1219](https://github.com/gastownhall/bdp/issues/1219). We implement both features and have run neither check. |
| Consent for a previewed delete ([#1168](https://github.com/gastownhall/bdp/issues/1168)) | Delete takes `ifAffected`, the token a preview returned, and refuses once the affected set has changed. |
| Indexes in `omit` beside `include` ([#1160](https://github.com/gastownhall/bdp/issues/1160)) | Both resolve against the original resource. |
| Computed properties, references, repeated IDs and counts in a file ([#1153](https://github.com/gastownhall/bdp/issues/1153), [#1164](https://github.com/gastownhall/bdp/issues/1164), [#1152](https://github.com/gastownhall/bdp/issues/1152)) | Computed values are ignored, references are judged against the state the file leaves, a repeated ID is refused, and `imported` is `created + updated + unchanged`. |
| Caller provenance ([#1144](https://github.com/gastownhall/bdp/issues/1144)) | Kept, with principals marked `writer-supplied`. A scope may declare that it keeps none, and then refuses it. |
| Markdown for ad hoc types and tombstones ([#1169](https://github.com/gastownhall/bdp/issues/1169), [#1179](https://github.com/gastownhall/bdp/issues/1179)) | The default for both. |
| A `calledBy` or `causedBy` that is no string ([#1178](https://github.com/gastownhall/bdp/issues/1178)) | `400 malformed-request`. |
| One version string, two framings ([#1199](https://github.com/gastownhall/bdp/issues/1199)) | Each candidate names its own version, and `BDP-Version` selects one. |
| Call outcomes, replay and signature changes ([#638](https://github.com/gastownhall/bdp/issues/638), [#681](https://github.com/gastownhall/bdp/issues/681)) | Conflicting key reuse is a bare `400`. Keys last at least seven days, and are looked up before the new signature is checked. A committed result that can't be returned is `503 committed-result-unavailable`. |
| Commit boundaries ([#967](https://github.com/gastownhall/bdp/issues/967)) | A commit's events are contiguous and the last carries `lastInTransaction: true`. |
| What a paged read preserves | Every page of one read, List included, comes from the state its first page saw. |
| Revision and HTTP validator | Separate. An ETag is neither a pin nor a write guard. |
| Revival ([#956](https://github.com/gastownhall/bdp/issues/956)) | Keeps the original `createdAt`. `ifAbsent` with `upsert` creates or revives and never overwrites. |
| CORS headers ([#955](https://github.com/gastownhall/bdp/issues/955)) | Expose `Allow` and `Retry-After`. |
| History exports and pins ([#944](https://github.com/gastownhall/bdp/pull/944)) | `ExportBegin.history` names the mode, and a faithful restore keeps revision tokens, pins and tombstones. |
| Invocation frames | Optional. Both carry `callId`, and the frame closes on settlement even if the reader left. |
| Open discovery on a multi-scope host | Only the root must be public. |
| Computed members in the schema ([#718](https://github.com/gastownhall/bdp/issues/718)) | Separate schemas for read, create, replace and merge. |
| Installable domain packages ([#1115](https://github.com/gastownhall/bdp/issues/1115)) | Annotation, Issue and Memory are published as YAML in one bundle with Set 1. |
| `stream<T>` at installation | A stream is its items alone and may stay open. |

## On our side

- Nothing evaluates Model's `BeadExpression` and `GraphExpression` trees; Stdlib query keeps its own encoding, and no
  Set 1 operation accepts an expression.
- Who a caller is comes from the provenance it sends. No scope here ties a token to a principal, so claims and comment
  authorship guard against mistakes and not against a caller who lies.
- A failure of the PostgreSQL store during a Call answers a fault Reply with `upstream-failure`, on the reading that a
  storage server is another service under `upstream-outcome`. A failure of the process itself stays a bare `500`.
- An unversioned scope holds a paged result in memory for 15 minutes, so a restart ends the walk with
  `410 cursor-expired`.
- **Supplied provenance is dropped where it must be refused.** The Nicia gateway and the graph scope declare
  `provenance: false`, so `caller-provenance-closed-input` has them refuse a Call that carries it before any effect.
  Both perform the write and answer success. Confirmed on both, December 29.
- A graph scope refuses a kind whose schema BDP cannot express, by the path to it: an intersection, a tuple with
  optional places or an open tail, keys held to a pattern, or a pattern with flags. Leave the kind out or simplify it.
- The Nicia gateway has run only against a simulated Brain, and has gaps of its own.
  [Known gaps](./nicia-integration.md#known-gaps)

## For TypeGraph

A graph scope could offer more if TypeGraph had public APIs for these:

- **Listing a record's versions, and commits in order.** Without them a graph scope cannot be versioned or offer
  revisions and a change log.
- **Reviving a soft-deleted edge.** `create` revives a deleted node but refuses a deleted edge's key.

## Pinned source and automated evidence

`pnpm check:bdp` verifies every vendored artifact by Git blob ID and SHA-256, and refuses a file the pin does not list.
It then checks that the published package bundle agrees with its manifest, with the pinned sources and with itself:
digests, operation names and authorities, schema references and Problem codes. The ledger holds one entry for each
requirement heading in the pinned sources, 246 in all.
[Obligation ledger](../conformance/obligations.json)

Each ledger entry assesses one clause once, against the checks registered as its evidence. The gate derives the
outcome for every implementation from that assessment:

- An implementation whose profile does not meet the entry's requirements is `not-applicable`, and so is every
  implementation for a clause that binds only clients or authors. A requirement names a scope trait
  (`scope.revisionModel=versioned`), an intrinsic or one of its features (`intrinsic:changes.sse`), or an operation the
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
upstream is a simulated Brain, the graph scope serves a writable SQLite graph, and the Durable Object
runs in a local workerd. The rest is storage, trace and adapter tests for the implementations they name. The gate
rejects:

- unregistered evidence, and a registered check that witnesses no pinned clause, unless it names the line of a pinned
  rule outside every requirement heading, such as the CORS preflight rule;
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

On December 29, 2026, RC8.1.2 was deployed to the control-plane Worker and its read probe passed all nine observations
over the public internet, on a store created after the deployment. Between two such stores, a data-only file imported
whole, and was refused once a package digest in it was changed.

On December 3, 2026 the deployed Cloudflare Worker passed the read probe over the public internet after one fix. The
first run failed the point-read ETag check: Cloudflare compressed the reply and weakened its ETag to `W/"…"`, which no
longer matched the quoted revision and could never satisfy a strong `If-Match`. The Worker now marks every reply
`Cache-Control: no-transform`, so the edge leaves the body and ETag as the handler wrote them.
