# BDP draft implementation findings

As of December 8, 2026, the provider targets Beads Protocol Core v0.2.3 draft at upstream
[`0a8d3e02`](https://github.com/gastownhall/bdp/tree/0a8d3e0290e9744e6006ca9756318759cc069e13), the RC4 stamp that
carries Reflection V1 ([#653](https://github.com/gastownhall/bdp/pull/653)) plus the `call` addressing ruling
([#728](https://github.com/gastownhall/bdp/pull/728)). The canonical Core source last changed in
[`68af8b46`](https://github.com/gastownhall/bdp/commit/68af8b46d6fe2d72914d08929d7515fe47d23c7e).
[Source lock](../conformance/bdp-pin.json)

## Changes adopted from the previous pins

The previous pin was [`ae2c501e`](https://github.com/gastownhall/bdp/tree/ae2c501e22a4f38270dc1329f2e6926dd5fc6ea6).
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
([#615](https://github.com/gastownhall/bdp/issues/615)), intrinsic resources in a versioned scope
([#617](https://github.com/gastownhall/bdp/issues/617), [#695](https://github.com/gastownhall/bdp/issues/695)), the
authority pin in an unversioned scope ([#619](https://github.com/gastownhall/bdp/issues/619)), and the shape of the
`BDP-Provenance` write header ([#641](https://github.com/gastownhall/bdp/issues/641)).

## Pinned source and automated evidence

`pnpm check:bdp` verifies the five vendored artifacts by Git blob ID and SHA-256, extracts the Core
`normative` annotations including indented field annotations, records the two List sort clauses,
and checks Appendix D's bindings and nested status clauses and Appendix E's guarantees. It checks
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

On December 8, 2026, at the current pin, the built CLI ran over loopback HTTP on Node 24.23.0, and all 12 read-probe
observations passed against the SQLite provider. The rest of this section was observed at earlier pins.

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

This section was observed at the previous pin. At the current pin the upstream kit still reads the changefeed at the
bare `/sys/changes` path, which this provider now serves as the channel descriptor
([#652](https://github.com/gastownhall/bdp/issues/652)).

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
