# BDP draft implementation findings

As of December 20, 2026, two upstream revisions matter here:

- **Pinned:** Beads Protocol 0.2.3 RC7 at
  [`b90946c4`](https://github.com/gastownhall/bdp/tree/b90946c40ce6e007353b3f1c3415de1852d59c9d). The obligation ledger
  assesses this provider against it.
- **Served:** the single-file Core 0.2.3 draft at
  [`334454a4`](https://github.com/gastownhall/bdp/tree/334454a4fbece71f7b3c6ec14532acecd91de4b7). The routes still
  implement it, and discovery reports it as the revision, until phase 1 of the
  [migration plan](./bdp-rc7-migration-plan.md).

[Source lock](../conformance/bdp-pin.json). Earlier pins are recorded in this file's Git history.

## Open upstream items

Reviewed against upstream `main` at [`ec8dc885`](https://github.com/gastownhall/bdp/tree/ec8dc885c01eb1b606d27bdef8bc17b12556fea2)
on December 20, 2026. No contract source or bundle file has changed there since the pin.

### Settled

Upstream closed every thread we had open between December 17 and 20. These are the answers, with what they mean here.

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
| OpenAPI agreement | Moot for us. The link is optional and we will drop it. |

### Decided against us

- **`list` in the minimum.** Protocol §7.1 now requires the root, capabilities, both indexes, `show` and `list` of every
  HTTP scope. Our request on [#951](https://github.com/gastownhall/bdp/pull/951) to make `list` optional got no reply
  before it merged. Nicia meets everything except `list`.

### Open, awaiting upstream

- **Guarding a delete preview** ([#951](https://github.com/gastownhall/bdp/pull/951#discussion_r4934720550)). A
  dependent added between preview and execution is still deleted without the caller's consent. Core says a preview
  "confers no rights or reservation" and has no plan token. No reply, and the pull request has merged, so a new issue
  is needed to reopen it. The RC7 Annotation draft makes it concrete, since deleting a target retires its Comments, and
  marks consent as still under review. This provider will hit the case once it installs Annotation.
- **RC6 and RC7 advertise the same version** ([#1114](https://github.com/gastownhall/bdp/issues/1114)). Both say `0.2.3`,
  and they are incompatible: RC6's closed descriptor schema rejects RC7's `authentication`, and RC7's rejects RC6's
  `base`. The published `bdp-check` pins RC6, so it will fail a correct RC7 scope that advertises login.
- **RC7 domain packages have no installable form** ([#1115](https://github.com/gastownhall/bdp/issues/1115)).
  Annotation, Issue and Memory are published only as Lumen source, so a provider can't install them without the private
  compiler. This blocks plan phase 8.

### Not yet raised

- **Markdown for an informal type.** Show defaults to Markdown for resources "covered by Model Markdown Projection",
  which reads its selectors from an installed type. Is a resource whose type is informal covered?

This and the delete-preview question are drafted in [bdp-feedback-drafts.md](./bdp-feedback-drafts.md).

### On our side

- Reusing a create key for a different target returns the first resource. It must become a bare `400` (plan phase 3).
- Replies do not expose `Allow` to cross-origin clients (plan phase 1).
- The read probe accepts a refusal or the current representation for a pinned read of an intrinsic. The served contract
  fixes it at `400 invalid-parameter`. Correct this when the probe is rewritten for the new contract.
- The upstream provider kit was last run at pin `38eedfb4`. The plan's external checks replace it.

## Pinned source and automated evidence

`pnpm check:bdp` verifies every vendored artifact by Git blob ID and SHA-256, and refuses a file the pin does not list.
It then checks that the published package bundle agrees with its manifest, with the pinned sources and with itself:
digests, operation names and authorities, schema references and Problem codes. The ledger holds one entry for each
requirement heading in the pinned Protocol, Core, Model and Stdlib sources, 164 in all.
[Obligation ledger](../conformance/obligations.json)

Each ledger entry assesses one clause once, against the checks registered as its evidence. The gate derives the
outcome for every implementation from that assessment:

- An implementation whose scope traits or target do not meet the entry's requirements is `not-applicable`, and so is
  every implementation for a clause that binds only clients or authors. A profile's target lists the optional intrinsics
  and operations the implementation is to offer, so something planned but missing counts as a gap.
- Otherwise the outcome keeps the assessment, narrowed to the checks that run on that implementation. It is a
  `gap` when none of them runs there, and `partial` when an engine limit stops one of them.
- An exception records what one implementation's checks leave unverified. It cannot claim more than those checks
  support, and the gate rejects one that does.

Every `gap` and `partial` entry names the plan phase that closes it. A profile also records the capabilities its
implementation serves today, which the suite compares with the live document.
[Implementation profiles](../conformance/implementations.json)

Most evidence is one shared HTTP conformance suite. It runs every case that an implementation's profile admits against
SQLite, PGlite, PostgreSQL, the Cloudflare Durable Object, the Nicia gateway and the graph scope. The Nicia gateway's
upstream answers come from Brain response fixtures, the graph scope reads a seeded SQLite graph, and the Durable Object
runs in a local workerd. The rest is storage, trace and adapter tests for the implementations they name. The gate
rejects:

- unregistered evidence, and a registered check that witnesses no pinned clause unless it is marked as testing only the
  served contract;
- a target or requirement that the pinned contract does not publish as optional;
- evidence that runs on no implementation the clause binds;
- stale exceptions;
- a registered check that Vitest does not collect exactly once on each implementation it runs on;
- a suite case that the registry does not name.

[Evidence registry](../conformance/evidence.json)

The independently runnable read probe uses public HTTP and fixed routes. Its report identifies passed,
failed and skipped observations. An optional fixture path is relative to the scope, with segments
URL-escaped. Set `BDP_PROBE_TOKEN` for authentication. [Read probe](../scripts/probe-bdp-core.mjs)

## Packaged provider HTTP checks

On December 14, 2026, the read probe ran in process on Node 24.24.0 through the Fetch handler, and all 11
observations passed against an in-memory SQLite provider.

On December 3, 2026 the deployed Cloudflare Worker passed the read probe over the public internet after one fix. The
first run failed the point-read ETag check: Cloudflare compressed the reply and weakened its ETag to `W/"…"`, which no
longer matched the quoted revision and could never satisfy a strong `If-Match`. The Worker now marks every reply
`Cache-Control: no-transform`, so the edge leaves the body and ETag as the handler wrote them.
