# BDP draft implementation findings

As of December 2, 2026, the provider targets Beads Protocol Core v0.2.3 draft at upstream
[`38eedfb4`](https://github.com/gastownhall/bdp/tree/38eedfb480ca6268894c121dc9281f521091e6f8).
The canonical Core source last changed in
[`23d0cdc4`](https://github.com/gastownhall/bdp/commit/23d0cdc4a3a018fec76b63956c68fba1d85daeb0).
This pin declares List's optional `SortKey` using `direction`, adds Call's pre-dispatch Problem statuses,
and adds generated fallback arms for unknown `IdentityBasis` and `Outcome` variants.
[Source lock](../conformance/bdp-pin.json)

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
