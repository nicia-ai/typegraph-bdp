# BDP draft implementation findings

As of December 6, 2026, the provider targets Beads Protocol Core v0.2.3 draft at upstream
[`02c27aa3`](https://github.com/gastownhall/bdp/tree/02c27aa3d44c4d36d6997a3ecc4b7b9e93e3a6b2).
The canonical Core source last changed in
[`c1ca4a28`](https://github.com/gastownhall/bdp/commit/c1ca4a28a6bce611a6d6e72e0fca2e05a6ec4325).
[Source lock](../conformance/bdp-pin.json)

## Changes adopted from the previous pin

The previous pin was [`38eedfb4`](https://github.com/gastownhall/bdp/tree/38eedfb480ca6268894c121dc9281f521091e6f8).
These upstream changes alter what this provider serves:

- `pull` moved to the action fence at `GET /{channel}/-/pull`, and `push` to `POST /{channel}/-/push`. A bare
  `GET /sys/changes` is now a `get` of the channel descriptor, and a bare resource read refuses feed controls.
- `ConditionKind` is advertised in its wire spelling, so List advertises `is-type`
  ([#606](https://github.com/gastownhall/bdp/issues/606)).
- `TypeDef`, `PackageDef` and the typed `/sys` discovery roots left Core; installed types are a future stdlib
  profile's concern ([#601](https://github.com/gastownhall/bdp/issues/601)). The graph scope now publishes each kind
  as a JSON Schema in its `types` document, which its records name as their authority.
- `authority.rev` is optional, and a type is frozen at inception only when its authority is pinned. The text now
  settles the conflict between the authority pin and an unversioned scope, which the graph scope's ledger exceptions
  recorded, although [#619](https://github.com/gastownhall/bdp/issues/619) is still open.

These upstream changes needed no code change: `ProjectedResource` keeps `id` and `type` under every
projection ([#588](https://github.com/gastownhall/bdp/issues/588)); the discovery version key is `version`
([#604](https://github.com/gastownhall/bdp/issues/604)); and List is page-only
([#614](https://github.com/gastownhall/bdp/issues/614)). The patch ancestor rule
([#593](https://github.com/gastownhall/bdp/issues/593)) reduces here to the root and envelope paths the provider
already refuses, because no installed schema declares a nested non-settable member.

These upstream issues on behaviour this provider depends on are still open: `Vary` on negotiated reads
([#602](https://github.com/gastownhall/bdp/issues/602), [#631](https://github.com/gastownhall/bdp/issues/631)),
CORS ([#603](https://github.com/gastownhall/bdp/issues/603)), the undeclared `temporarily-unavailable` code
([#615](https://github.com/gastownhall/bdp/issues/615)), intrinsic resources in a versioned scope
([#617](https://github.com/gastownhall/bdp/issues/617), [#695](https://github.com/gastownhall/bdp/issues/695)), and
the shape of the `BDP-Provenance` write header ([#641](https://github.com/gastownhall/bdp/issues/641)).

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

On December 6, 2026, at the current pin, the built CLI ran over loopback HTTP on Node 24.23.0, and all 12 read-probe
observations passed against the SQLite provider. The rest of this section was observed at the previous pin.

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
