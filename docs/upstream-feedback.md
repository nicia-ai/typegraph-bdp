# BDP draft implementation findings

As of December 15, 2026, the provider targets Beads Protocol Core v0.2.3 draft at upstream
[`334454a4`](https://github.com/gastownhall/bdp/tree/334454a4fbece71f7b3c6ec14532acecd91de4b7). Core is written as
literate Lumen, `core.lumen.md`, which last changed in
[`4b47af72`](https://github.com/gastownhall/bdp/commit/4b47af726718a00be9849a635da90a55fabd6d26).
[Source lock](../conformance/bdp-pin.json)

## Changes adopted from the previous pin

The previous pin was [`66ccf60d`](https://github.com/gastownhall/bdp/tree/66ccf60df424f671c603c1e5c3b88fd8c8f4d026).
Core retired `Page<T>` and `ReadRequest` ([`48771ca9`](https://github.com/gastownhall/bdp/commit/48771ca9d3bf798994de8be67bb59b5463307618)).
`ResourcePage` is now a type of its own, `export` takes `after` and `limit` directly, and body-form spill lists the
fields of its body. The wire is unchanged, so no code changed. Pages here already have the `ResourcePage` shape, and
this provider offers no `export`, `sort` or body-form spill. Four clauses were reworded and keep their assessments:
`req:list-condition-sort-query-json`, `req:export-honors-after-and-limit`, `req:export-chunk-framing` and `http:D.4`.

`call` binds arguments by parameter name ([#961](https://github.com/gastownhall/bdp/issues/961)):
`Request.arguments` is an object keyed by parameter name, and the former name/value array faults
`400 malformed-request`. The new `req:call-named-arguments` is a gap, since this provider offers no `call`.

The rest of the range is outside Core: the temporary `proposed` package
([#871](https://github.com/gastownhall/bdp/pull/871)), Memory link writes
([#953](https://github.com/gastownhall/bdp/pull/953)) and `bdp-cli` exit codes
([#954](https://github.com/gastownhall/bdp/pull/954)). Earlier pins are recorded in this file's Git history.

## Open upstream items

Reviewed against upstream on December 15, 2026. Items that shipped, were answered or were closed are removed.

### Raised, awaiting upstream

- **Call outcomes and replay** ([#638](https://github.com/gastownhall/bdp/issues/638)). Our outcome table is folded
  into the December 15 design review there, with key reuse ([#681](https://github.com/gastownhall/bdp/issues/681))
  and the dispatch boundary ([#582](https://github.com/gastownhall/bdp/issues/582)). Still open: the key-conflict
  status, the replay window and a "committed, result unavailable" signal for a lost stream reply, which our
  [#952 review](https://github.com/gastownhall/bdp/pull/952) asked for. `req:call-stream-retry` now leaves recovery to
  each operation. Our other #952 ask, a `CallLeave` that always carries `callId` and settles once even after the
  reader leaves, has no answer.
- **`list` in the Basis minimum** ([#951](https://github.com/gastownhall/bdp/pull/951)). Basis still requires
  discovery, `show` and `list`. We asked for `list` to be optional so a point-read gateway like Nicia qualifies. No
  reply.
- **What a history export contains, and pins across restore** ([#944](https://github.com/gastownhall/bdp/pull/944)).
  `ExportBegin` does not say whether a file is current state or history, and a faithful restore that mints new revision
  tokens breaks other resources' pins. No reply.
- **`revive` on a package edge** ([#956](https://github.com/gastownhall/bdp/issues/956)). `createdAt` and `ifAbsent`
  under `revive` are unstated, and the Issue package's remove-then-re-add of a Dependency needs an atomic revive of a
  retired pair. No reply.
- **CORS response headers** ([#955](https://github.com/gastownhall/bdp/issues/955)). Narrowed to exposing
  `Retry-After` and `Allow`. The maintainers asked for a browser test that reads them on a `503` and a `405`; we could
  contribute it.
- **Open discovery on a multi-scope host** (email). No answer.

### Not yet raised

- **Cut preservation on an unversioned scope.** `req:enumerate-continuation` says a continuation MUST preserve the
  cut. The graph scope pages current state, so it cannot. Our comment on #946 asked this of channels, and #946 closed
  as superseded without an answer. Should an unversioned scope advertise live paging instead?
- **Binding a cursor to its caller.** `req:enumerate-continuation` binds a cursor to "the caller". This provider's
  `authorize` is an opaque decision on each request, so it binds a cursor to its route, target, filter and projection
  only. What identifies the caller: a credential, which rotates, or an identity the scope may not know?
- **Which `BDP-*` headers are reflected.** Every reply echoes the request's `BDP-Cause`, so
  `req:transport-vary-header` puts `BDP-Cause` in every `Vary`, and a shared cache keys every read on it. Is the cause
  echo meant to count?
- **The OpenAPI description and offered primitives.** `req:service-links-relations` requires an advertised description
  to agree with the scope's declarations. This provider links Core's own description, which also describes primitives
  the scope refuses with `405`. Does agreement require trimming it? The link is optional, so dropping it is the
  fallback.
- **`after` alone on `enumerate`.** `req:revisions-continuation` says history resumes "with just `after`", and the
  `Cursor` rule says the same for `export`. `req:enumerate-continuation` only applies the `Cursor` comparison. Say
  explicitly that `after` alone continues the original selection.
- **Commit boundaries on `/-/changes`.** A `limit` can split one commit's events across reads, and `ChangeEnvelope`
  carries a `transaction` but no count or end marker. A replica cannot tell that it has every event of a commit.

Still open from earlier pins: computed members are schema-required on every access mode
([#718](https://github.com/gastownhall/bdp/issues/718)).

### On our side

- The read probe accepts a refusal or the current representation for a pinned read of an intrinsic. Core now fixes it
  at `400 invalid-parameter`, so the probe should require that.
- Reusing a create key for a different target returns the first resource. Upstream's proposal is a bare `409` key
  conflict; adopt it when #638 settles.
- The upstream provider kit has not been rerun since pin `38eedfb4`.

## Pinned source and automated evidence

`pnpm check:bdp` verifies the six vendored artifacts by Git blob ID and SHA-256. It extracts the
`normative` annotations, including indented field annotations, from the declarations extract, and records
the two Enumerate sort clauses, Appendix D's bindings and status clauses, and the §4 guarantees from the
literate source. It checks
operation routes, statuses, Problem media types and codes, the open-union projections and the
optional SortKey projection against the pin.
[Obligation ledger](../conformance/obligations.json)

Each ledger entry assesses one clause once, against the checks registered as its evidence. The gate derives the
outcome for every implementation from that assessment:

- An implementation whose advertised capabilities or declared traits do not meet the entry's requirements is
  `not-applicable`. Each implementation's profile records the capabilities it must serve exactly.
- Otherwise the outcome keeps the assessment, narrowed to the checks that run on that implementation. It is a
  `gap` when none of them runs there, and `partial` when an engine limit stops one of them.
- An exception records what one implementation's checks leave unverified. It cannot claim more than those checks
  support, and the gate rejects one that does.

[Implementation profiles](../conformance/implementations.json)

Most evidence is one shared HTTP conformance suite. It runs every case that an implementation's profile admits against
SQLite, PGlite, PostgreSQL, the Cloudflare Durable Object, the Nicia gateway and the graph scope. The Nicia gateway's
upstream answers come from Brain response fixtures, the graph scope reads a seeded SQLite graph, and the Durable Object
runs in a local workerd. The rest is storage, trace and adapter tests for the implementations they name. The gate
rejects:

- unregistered evidence and unused registry entries;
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
