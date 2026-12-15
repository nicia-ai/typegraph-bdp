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
The rest of the range is outside Core: the temporary `proposed` package
([#871](https://github.com/gastownhall/bdp/pull/871)), Memory link writes
([#953](https://github.com/gastownhall/bdp/pull/953)) and `bdp-cli` exit codes
([#954](https://github.com/gastownhall/bdp/pull/954)).

`call` binds arguments by parameter name ([#961](https://github.com/gastownhall/bdp/issues/961)):
`Request.arguments` is an object keyed by parameter name, and the former name/value array faults
`400 malformed-request`. The new `req:call-named-arguments` is a gap, since this provider offers no `call`.

The pin before that was [`00080a9f`](https://github.com/gastownhall/bdp/tree/00080a9f404792bf73d5213c0998ff3213ab18b5).
Core retired channels and streams sequences over JSON Lines and server-sent events
([#952](https://github.com/gastownhall/bdp/pull/952)), and made OpenAPI an optional link
([#958](https://github.com/gastownhall/bdp/pull/958)):

- `Channel`, `pull`, `push`, `transport` and `from` are gone, with `channel-not-pullable` and `channel-not-pushable`.
  `GET /sys/changes` and `GET /{id}/-/pull` now answer `404`. The store drops the `sys/changes` descriptor from its
  intrinsics, so a scope opened on older storage ends it. `channel` is no longer a reserved Core type path.
- `enumerate` and `revisions` continue at their own URL. A page carries a cursor exactly when more matches remain,
  and the next request repeats the read with `after`. The cursor carries the read, its target, the filter and the
  projection of the first page, and the store's signed cursor, so a request may send `after` alone. A different
  selection, a cursor from another read, and a limit of 0 or less are `400`; an absent limit is the maximum, and a
  larger one clamps to it. Pages are `Cache-Control: no-store`.
- `GET /-/changes` replaces the changefeed channel. It answers `application/jsonl` for an absent `Accept`, `*/*` or
  `application/jsonl`, one event a line, through the head observed at the start of the read, or for the first `limit`
  events after `after`. It reads the log in page-sized batches held to that head. Any other format is
  `406 not-acceptable`, a new Problem code, and so is any JSON read whose `Accept` excludes JSON. The capabilities
  advertise `changes: { sse: false }`: server-sent events are not offered.
- The descriptor's `links` lose `serviceDesc`. The root's `Link` header names the bundled OpenAPI document as
  `service-desc` with `type="application/openapi+json"`, and `changes` points at `/-/changes`.
- `Vary` names `Accept` and `BDP-Cause`. `transport` left it, and `req:transport-vary-header` now names every reflected
  `BDP-*` request header, which every reply's cause is. CORS no longer allows a `transport` request header.
- `storageClasses` is `["durable"]` again, since no `ephemeral` resource exists.
- The Pagination model replaces channel pulls with `Enumerate(selection, cap, resume)`, `Revisions` and
  `Changes(after, limited, cap)`, over three ids so a continuation can pass over a member its selection leaves out. It
  checks that a continuation keeps its cut and selection, that a cursor is bound to its read, and that a change read
  never carries a cursor.

These upstream changes needed no code change: `ExportBegin.changeOrdinal`, streamed `call` results and `ReadRequest`'s
`sort` concern primitives this provider does not offer. The read probe follows the new routes.

The pin before that was [`2092d822`](https://github.com/gastownhall/bdp/tree/2092d8220c938f2765b93d6be6f80495b2e9c5f2).
At `00080a9f`, requirements carried stable `req:` ids ([#940](https://github.com/gastownhall/bdp/pull/940)), so
the ledger keys most clauses by name instead of by position. The wire changed again under `0.2.3`:

- `list` is `enumerate` and `get` is `show` ([#819](https://github.com/gastownhall/bdp/pull/819)). `enumerate` and
  `revisions` are channel factories: the first answer is a window, and when more remain, or `limit` is 0, it names a
  channel holding every item from the first at the cut the request read. The answer is `Cache-Control: no-store`. A
  pull of that channel starts at its first item or after a cursor, and its last window has no cursor. This provider's
  channels are stateless: `sys/enumerations/<token>` encodes the stream, selection, projection and the store's signed
  origin cursor, so nothing is retained and nothing expires. The scopes that offer `enumerate` now advertise `pull`
  and the `ephemeral` storage class. The Pagination model gained `Enumerate`, `Revisions` and `PullChannel` actions
  and checks that a channel keeps its cut across writes.
- `format` is `transport`, a parameter of `pull` only ([#826](https://github.com/gastownhall/bdp/pull/826)). An
  omitted transport is `page`. `Vary` names `Accept, transport`.
- `cancel` is gone; this provider never offered it.
- `put` gains `revive` ([#855](https://github.com/gastownhall/bdp/pull/855)). This provider advertises
  `revive: false` and refuses `?revive=true` with `400 invalid-parameter`.
- The ordering operators compare only two values of one JSON type; a mixed pair is a no-match
  ([#846](https://github.com/gastownhall/bdp/pull/846)).
- A value the store would alter is `400 validation-failed` again ([#793](https://github.com/gastownhall/bdp/issues/793)),
  and the rule now covers metadata, in the body and in `BDP-Metadata`.
- A patch whose media type is not JSON Patch is `415 unsupported-media-type`
  ([#837](https://github.com/gastownhall/bdp/pull/837)).
- The Core authority has a value: the generated core document pinned at the spec revision
  ([#844](https://github.com/gastownhall/bdp/pull/844)). The intrinsics are served under it, and a write naming a Core
  type path under it is refused like a bare one.
- A relative authority is served anchored to the scope, `{ scope: <base>, id }`
  ([#843](https://github.com/gastownhall/bdp/pull/843)), and an ad-hoc type is never `is-a` a Core type
  ([#845](https://github.com/gastownhall/bdp/pull/845)). `is-a channel` now matches only `sys/changes`.
- An intrinsic always has a rev, even on an unversioned scope ([#860](https://github.com/gastownhall/bdp/pull/860)), so
  the Nicia gateway and the graph scope now revalidate `sys/capabilities` with `If-None-Match`.
- `GET /` and `GET /sys/capabilities` answer without credentials (D.2), and D.10 fixes the CORS header lists
  ([#856](https://github.com/gastownhall/bdp/pull/856)). Both the standalone Worker and the control plane now skip
  `authorize` for those two reads.

These upstream changes needed no code change: `temporarily-unavailable` is in `ProblemCode`
([#862](https://github.com/gastownhall/bdp/pull/862)); an unpinned reference forbids `rev`
([#857](https://github.com/gastownhall/bdp/pull/857)); `ExportBegin` splits `partial` into `filtered` and `projected`
([#853](https://github.com/gastownhall/bdp/pull/853)); the `not` condition
([#852](https://github.com/gastownhall/bdp/pull/852)), sort, export, import and `call` are not offered. The generated
`Bead` schemas are satisfiable again ([#757](https://github.com/gastownhall/bdp/issues/757)), so the conformance suite
validates the changefeed descriptor's body as a `Channel`.

These readings of the new text are this provider's own, and upstream has not confirmed them:

- An `Accept` that excludes JSON is refused `406` on every JSON read. `transport` now selects the pattern, and Core
  no longer says what `Accept` does, but an option a server accepts is applied or refused.
- A `transport` query parameter on `show` is an unknown parameter and refused `400`; the header is ignored, as Core
  says a read that takes no transport does not read it. Core does not say which a query spelling is.
- A forged or altered channel token is `404`, because no such channel exists. A cursor bound to another channel's
  selection is `400 invalid-parameter`.
- On the unversioned graph scope a channel cannot hold its cut: it pages current state, as `list` did.

## Upstream feedback at this pin

Open questions at `334454a4`, not yet raised:

- **Binding a cursor to its caller.** `req:enumerate-continuation` binds a cursor to "the caller". This provider's
  `authorize` is an opaque decision on each request, and no scope here has per-caller views, so it binds a cursor to
  its route, target, filter and projection only. What identifies the caller: a credential, which rotates, or an
  identity the scope may not know?
- **Which `BDP-*` headers are reflected.** Every reply echoes the request's `BDP-Cause`, so the new
  `req:transport-vary-header` puts `BDP-Cause` in every `Vary`, and a shared cache keys every read on it. The text at
  `00080a9f` named only a header reflected "in the representation". Is the cause echo meant to count?
- **The last JSON Lines record.** `req:call-stream-settlement` ends a call stream with a Reply that has no trailing LF.
  `req:changes-delivery` does not say whether the last change event ends with one. This provider ends every line with
  LF, which the upstream kit's reader accepts.
- **The OpenAPI description and offered primitives.** `req:service-links-relations` requires an advertised OpenAPI
  description to agree with the scope's declarations. This provider links Core's own description, which also
  describes primitives the scope refuses with `405`. Does agreement require trimming it to the offered primitives?
- **Cut preservation on an unversioned scope.** `req:enumerate-continuation` says a continuation MUST preserve the
  cut. The unversioned graph scope pages current state, so it cannot. The comment on #946 asked this of channels, and
  #946 closed without an answer.

Raised on December 13, 2026, at `00080a9f`:

- **Enumerate on an unversioned scope** (commented on [#946](https://github.com/gastownhall/bdp/issues/946)). Closed
  as superseded by #952 and #959, which keep `revisions` and resumable `export`. The cut question moves to the open
  list above.
- **Channels and `storageClasses`** (commented on [#942](https://github.com/gastownhall/bdp/issues/942)). Closed as
  superseded by #952: `enumerate` mints no `ephemeral` resource.
- **D.10's header lists** ([#955](https://github.com/gastownhall/bdp/issues/955)). The `transport` part is obsolete.
  The maintainers kept the issue open for the response headers: a browser test should read `Retry-After` on a `503`
  and `Allow` on a `405`.
- **`revive` and the envelope** ([#956](https://github.com/gastownhall/bdp/issues/956)). Still open.
- **`Accept` after `transport`** (email). Settled: D.8 adds `406 not-acceptable` for an `Accept` no offered
  representation satisfies.
- **Open discovery on a multi-scope host** (email). Still open.
- **Editorial** (email). `enumerate`'s `limit` now says "Positive page size, clamped to the advertised maximum", and
  `req:enumerate-continuation` says the service chooses when it is absent.

Settled since they were raised: `req:type-ref-filter-served-form` compares absolute authorities exactly as written, so
`{ scope: "uri", id: <base>/x }` and `{ scope: <base>, id: "x" }` differ, as this provider already treats them. D.8
declines any un-offered primitive with `405`, so `sys/capabilities/-/revisions` on a scope without `revisions` is `405`,
as this provider answers.

Still open from earlier pins: computed members are schema-required on every access mode
([#718](https://github.com/gastownhall/bdp/issues/718)).

The pin before that was [`ae2c501e`](https://github.com/gastownhall/bdp/tree/ae2c501e22a4f38270dc1329f2e6926dd5fc6ea6).
[#728](https://github.com/gastownhall/bdp/pull/728) rewords two clauses and needed no code change. `call` addresses an
Operation by its path-from-root, with no short form; this provider offers no `call`. `/sys/packages/<binding>/<name…>`
is now the reserved subtree where installed packages mount. The provider already refused client writes anywhere under
`sys/` and installs no package, so a member address there answers `404`; both are now tested.

The pin before that was [`02c27aa3`](https://github.com/gastownhall/bdp/tree/02c27aa3d44c4d36d6997a3ecc4b7b9e93e3a6b2).
The wire changed under the same `0.2.3` version. These upstream changes alter what this provider serves:

- `isType` takes a `TypeRef` and matches `exact` or `is-a`, the default; `prefix` is gone. No type here has a
  `BeadType`, so a type's refinement chain is its path within one authority, which Core's type-path note states, and
  `is-a` keeps the segment-bounded match. A reference with an authority matches only that authority's types, and pins
  a revision only when it names one. A reference without one names its path under any authority.
- `Channel` is a `PackageMember`, and its event schemas are `BeadSchema` values. The changefeed descriptor's
  `memberName` is its served path, `sys/changes`, because Core names neither the member nor its own authority. Its
  `pullSchema` is a `JsonType` whose `Url` source names this scope's service description, with
  `id: "#/components/schemas/ChangeEvent"`. The scope resolves nothing, so the schema is opaque pass-through.
- A `limit` above `maxLimit` clamps to it and pages on, instead of `limit-exceeded`. The Pagination model and its
  mutation tests now check the clamp.
- Create, put and patch refuse a bare `type` that is one of Core's reserved type paths with `400 invalid-parameter`
  ([#608](https://github.com/gastownhall/bdp/issues/608)). A bare type resolves through Core first, so only a write
  that supplies its own authority may use those paths. Core gives its own authority no value, so the intrinsics carry
  none and no write can name it explicitly.
- A served type reference normalises to an absolute authority ([#596](https://github.com/gastownhall/bdp/issues/596)).
  The graph scope's records named their types document as `{ id: "types" }`, the spec's own example of a relative
  authority. They now name it under the scope URL, so `createGraphScope` takes the handler's `baseUrl`, and an
  `is-type` authority without a scope resolves against that URL.

These upstream changes needed no code change: `Vary` on negotiated reads
([#602](https://github.com/gastownhall/bdp/issues/602), [#631](https://github.com/gastownhall/bdp/issues/631)), the
`?format=` dual and the empty field path ([#630](https://github.com/gastownhall/bdp/issues/630)) already behaved as
now specified, and are newly tested. The changefeed floor now binds only with `pull`
([#618](https://github.com/gastownhall/bdp/issues/618)), so the read-only projections are out of its scope. Deep-partial
projections ([#641](https://github.com/gastownhall/bdp/issues/641)) relax the schema this provider's nested selectors
already produced. Aliases, export chunk framing and `call` are not offered.

These readings of the new text are this provider's own, and upstream has not confirmed them:

- A pinned read of an intrinsic is refused even at its current rev, and so is its history, both `400
  invalid-parameter`. Core names no status, and a list item's `id` carries the rev, so a client following it is
  refused ([#695](https://github.com/gastownhall/bdp/issues/695)).
- An unversioned scope serves its intrinsics without a rev, as it serves every resource, so they cannot be
  revalidated there. Core gives an intrinsic a validator and an unversioned scope no `rev` anywhere.

- A `TypeRef` without an authority matches any authority. Core says only that a relative reference "resolves in-scope".
- `is-a` over a type with no `BeadType` follows the path. Core defines `is-a` only through `supertypes`.
- A client may still write `channel/custom` bare, and `is-a channel` then matches it beside `sys/changes`. Core
  reserves only the exact identities, yet says an `isType` over a Core type "never mixes in client data".
- The changefeed relays a written relative authority as written. Core requires a denormalized `ChangeEnvelope` type to
  be absolute, but a point read of the same resource returns the written form.
- The generated `Channel`, `BeadType` and `Operation` definitions are an `allOf` of separately closed records, and
  `Bead` itself admits only `{}`, so no body validates against them. The conformance suite validates the descriptor's
  `pullSchema` as a `BeadSchema` instead.

These upstream issues on behaviour this provider depends on are still open: CORS
([#603](https://github.com/gastownhall/bdp/issues/603)), the undeclared `temporarily-unavailable` code
([#615](https://github.com/gastownhall/bdp/issues/615)), how an intrinsic answers a pinned read and its history
([#695](https://github.com/gastownhall/bdp/issues/695)), and the shape of the `BDP-Provenance` write header
([#641](https://github.com/gastownhall/bdp/issues/641)).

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

On December 14, 2026, at the current pin, the read probe ran in process on Node 24.24.0 through the Fetch handler, and
all 11 observations passed against an in-memory SQLite provider. Core names no status for a pinned read of an
intrinsic, so the probe takes either a refusal or the current representation there. The rest of this section was
observed at earlier pins.

The packed CLI ran over loopback HTTP on Node 24.23.0. All 12 read-probe observations passed against
the SQLite provider, including both snapshot transport refusals, the 4096-byte request-context floor,
intrinsic inventory, Channel descriptor selection, and feed cursor resume. A write/read/restart run
also exercised registered media-type authority, numeric precision, snapshot consistency and SQLite durability. The
Nicia gateway passed eight observations and skipped four gated by List, History or Pull. Its upstream
requests went to local Brain response fixtures.

On December 3, 2026 the deployed Cloudflare Worker passed all 12 read-probe observations over the public internet.
The first run failed the point-read ETag check: Cloudflare compressed the reply and weakened its ETag to `W/"…"`,
which no longer matched the quoted revision and could never satisfy a strong `If-Match`. The Worker now marks every
reply `Cache-Control: no-transform`, so the edge leaves the body and ETag as the handler wrote them.

## Upstream provider kit

This section was observed at an earlier pin and the kit was not rerun at the current one. Its feed checks now read
`/-/changes` as this provider serves it, so the bare `/sys/changes` discrepancy
([#652](https://github.com/gastownhall/bdp/issues/652)) is gone.

Upstream retired the stale manifest that previously stopped the v0.2 kit before the first
endpoint request. The current read-only runner computes a verdict over the cases it executes and
refuses qualification for scopes advertising mutations. The older Core/Write kit has moved to
the upstream history archive. The entry-point guide still advertises the previous default kit,
and the read-only guide still names an absent `scripts/v02-provider-kit.node-test.mjs`.
[Manifest retirement](https://github.com/gastownhall/bdp/pull/563)
· [Entry point](https://github.com/gastownhall/bdp/blob/38eedfb480ca6268894c121dc9281f521091e6f8/scripts/current-provider-kit.mjs)
· [Read-only guide](https://github.com/gastownhall/bdp/blob/38eedfb480ca6268894c121dc9281f521091e6f8/docs/v02-read-only-provider-kit.md)

The upstream runner at this pin made 11 exchanges with SQLite and 10 with the Nicia fixture with
`allowRefusalProbes` enabled. Both reports ended in `harness-error` (exit 3). Each passed the HTTP and
request-context cases, failed discovery and absence, reported harness errors in sorting and live
stream checks, marked five rows inapplicable, and left 21 unrun. Discovery rejected the capability
resource's wire shape. The absence row observed 404 for a plain missing ID and 400 after adding an
unadvertised selector. The kit expected 404 in both cases. The SQLite profile advertises writes
and is outside the read-only kit's admission.
[Runner cases](https://github.com/gastownhall/bdp/blob/38eedfb480ca6268894c121dc9281f521091e6f8/scripts/v02-provider-kit/runner.mjs#L251-L371)
