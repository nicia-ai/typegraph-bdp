# Implementation plan: complete BDP 0.2.3 RC7

20 December 2026 · Status: approved; phase 0 done

**Goal:** implement the whole 0.2.3 contract on the TypeGraph scope, not the required minimum. That means every
intrinsic in Protocol, all of Core, the installable type system in Model, and all four Stdlib reads. The Annotation,
Issue and Memory packages follow.

## Where upstream stands

On 20 December BDP's maintainer called RC7 and 0.2.3 design complete. Graph traversal landed last and is still being
refined, and 35 triaged issues were out for fixes. So the order below starts with the settled parts and leaves graph
until late.

Upstream `main` is at [`b90946c4`][main]. The RC7 contract landed on 19 December, and nothing we would pin has changed
since 21:49 PST that day. The later commits are conformance and client work.

- **Our pinned source is gone.** `core.lumen.md` and `bdp.md` were deleted from `main`. The RC6 tag
  [`18a819a4`][rc6] keeps them. Our pin at `334454a4` still verifies, but it can't move forward.
- **The contract is [Protocol][protocol], [Core][core] with its [wire formats][wire], and [Model][model].** Protocol
  and Core are `candidate`. Model and Stdlib are `draft`. No **Open** blocks remain in any of them.
- **The schema and operation catalog are now published.** [`specs/generated/set1/`][set1] holds eight files that need no
  Lumen compiler: the package YAML, `operations.json` and `set1.schema.json`. Upstream calls them a 0.2.3 release gate
  and tests against the same bytes. On 20 December we checked all eight source hashes and all seven payload hashes,
  and upstream's offline consumer passed (11 operations, 151 definitions). Manifest SHA-256:
  `e13017c3c31513b365284dda3262f27610fbe88d9c2bf097f3b4f01cd9f82aa6`.
- **RC7 is not tagged.** The bundle calls itself a working snapshot, and its package authorities are engineering URNs
  that change with each build. Expect at least one re-pin before release.

- **The domain packages can't be installed yet.** Annotation, Issue and Memory have RC7 sources, but upstream publishes
  installable YAML only for Model, Core and Stdlib. We asked for theirs in [#1115][yaml-issue]. Building them needs the
  private Lumen compiler. The `beads-oss` package is named in upstream's README, but its source is not in the
  repository.

## Scope

| Part | Target | Limits |
| --- | --- | --- |
| Protocol | All intrinsics: discovery, Show, List, revisions, changes (JSONL and SSE), types, operations, export, import, Call | None expected |
| Core | All seven members, every guard, and history export and import with continuation and atomic import | None expected |
| Model | Install any package from its YAML; validate bodies; computed and read-only properties; managed relationships; write registration | Upstream defines no installation route, so packages are installed through configuration |
| Stdlib | `query`, `count`, `search` and `graph` | Semantic and hybrid search need an embedding function from the embedder. `regex` needs a linear-time engine, or we leave it out of `matchModes`. |
| Domain packages | Annotation (6 operations), Issue (25), Memory (18) | Blocked on published YAML |
| `operation` (`eval`, `exec`, `lambda`, `cond`, `map`) | Reconsider after the domain packages | Draft, outside the release bundle |
| `beads-common`, `stdlib-proposed` | Out | Not release packages |

This applies to the TypeGraph scope on SQLite, PGlite, PostgreSQL and Durable Objects. The graph scope should gain every
read its data supports, including `query`, `count` and `graph`. Nicia stays limited by the Brain API.

## What changed since the 18 December version of this plan

| Change upstream | Effect on this plan |
| --- | --- |
| Public bundle ([#1040][bundle-pr]) | Settles where signatures come from. No RC7 build of our own. |
| [#1004][metadata-pr] merged, then revised | No longer a reason to wait. `outputMode` was dropped: `Accept` alone selects the format. |
| Invocation frames became optional (`changes.tracing`) | Tracing can come after the writes (phase 5) instead of blocking them. |
| `types` and `operations` became mandatory | Every scope serves both indexes, including the graph scope and Nicia. Either may be empty. |
| Formats follow from the signature | Core `list` must offer JSON, Markdown, JSONL and SSE. `create`, `update` and `delete` must offer JSON and Markdown. |
| Login discovery | A scope that authenticates callers must advertise `authentication.methods` on the root. |
| `lastInTransaction` is required on every resource event | The change format does change. |
| `ifAbsent` on `update` | New guard: create or revive, never overwrite a live resource. |
| `committed-result-unavailable` and `upstream-failure` | Two new Problem codes. |
| `base` left the service descriptor | Remove it. The descriptor schema is closed. |
| Export and import settled | Now stable enough to build (phase 5). |

One correction of our own: the list-order change does not depend on engine collation. `orderKey` already stores hex, so
only its encoding changes, from UTF-16 code units to UTF-8 bytes.

## What changes for this provider

| Area | Today (single-file Core at `334454a4`) | RC7 target |
| --- | --- | --- |
| Writes | `-/create`, `PUT`, `PATCH`, `DELETE`, plus dry-run delete | `POST /{op}/-/call` to Core `create`, `update` and `delete` |
| Update | A whole-body put or a JSON Patch | `Edit<T>` (`replace`, `merge` or `jsonpatch`), separately for body and metadata, with retyping, `upsert` revival and `ifAbsent` |
| Delete | Retire one resource, with `dryRun` | `DeleteResult {affected, cascadeRequired, dryRun}`. Without a package deletion policy, only the target is affected. |
| Filtered reads | `-/enumerate`: snapshot pages, signed cursors, projection | Core `list` through Call: `where`, `sort`, `limit` and `select`. One finite result, no continuation. |
| Full walk | `-/enumerate` | `GET /-/list`: a live walk with `after` set to an ID |
| List order | Hex of UTF-16 code units | Unsigned UTF-8 byte order of the full ID |
| Revisions | Cursor in the body | Array body; continuation in `Link: rel="next"`, bound to caller, scope, resource and snapshot |
| Show | JSON | JSON or Markdown (Markdown when `Accept` is absent), `select`, `Link: rel="service"` on every 200 |
| Discovery | JSON descriptor with `base`; OpenAPI link | Markdown by default, JSON on request; no `base`; `authentication.methods` when tokens are required |
| Backup | None | `GET /-/export` and `POST /-/import`, current state and history |
| Stdlib | None | `query`, `count`, `search` and `graph` |
| Types | Names only | Installed `BeadType` descriptors that validate bodies and declare references |
| Reflection | None | `GET /-/types` and `GET /-/operations`, mandatory, in Markdown, JSON and JSONL |
| Changes | Resource events | The same events, each with `lastInTransaction` |
| Replay | Create only; reusing a key for another target returns the first resource | Any accepted Call key, kept at least seven days. Conflicting reuse is a bare `400`. The original result returns with its `callId`. |
| Headers | `BDP-Cause`, `BDP-Transaction`, `BDP-Metadata`, `BDP-Provenance` | None of them. Those values travel in the Call `Request` and `Reply`. `BDP-Meta-*` carries declared service metadata only. |
| Absent optional read | `405` | `501 capability-not-supported`; `405` only for a wrong method on a known target |
| Errors | Problem on every refusal | Bare Problem before dispatch; after it a `Reply` with `success`, `failure` (409) or `fault` (the Problem's status) |

## Phases

Each phase is one or more PRs that keep `pnpm check` green, so each one updates the TLA+ models, traces, AST locks and
docs for the code it changes. Old routes are removed outright, with no compatibility layer.

Three design choices come early because later phases depend on them:

- **Commits hold many resources.** Today one commit is one revision at one ordinal. Cascading deletes, history import and
  the domain packages all change several resources at once. Phase 3 gives each revision its own ordinal and groups them
  by `transaction`.
- **Packages are data.** The phase 2 installer reads any package's YAML. Core and Stdlib go through it like any other
  package, so nothing is hard-coded for them except their handlers.
- **References are indexed at commit.** `graph`, `via`, managed relationships and package deletion rules all need the
  same index. Phase 6 builds it once.

### 0. Pin, ledger and gate (done)

- **Pin:** `b90946c4`, with eight sources, LICENSE and the eight bundle files. The gate checks the bundle against its
  manifest, the pinned sources and itself.
- **Served contract:** the routes still implement `334454a4` until phase 1, so its OpenAPI document and JSON Schema stay
  in `conformance/served/`, pinned separately. `SPEC_REVISION` stays there too, because discovery reports it as the
  revision implemented. Both go in phase 1.
- **Ledger:** 164 requirements: Protocol 68, Core 31, Model 42 and Stdlib 23. An earlier count of 165 included an example
  inside a code fence. Each unfinished one names the phase below that closes it.
- **Profiles:** each implementation keeps the capabilities it serves today and gains a `target`: the optional intrinsics
  and operations it is to offer. The gate rejects a name the pinned contract does not publish.
- **Evidence:** 26 of the 54 registered checks already witness an RC7 requirement. The other 28 test only the served
  contract and are marked `"contract": "served"`. Replace or remove them as their routes go.
- **Client-only requirements** bind no provider, so the ledger marks them `outside`.

Starting point, as `pnpm check:bdp` reports it:

| Implementation | Covered | Partial | Gap | Not applicable |
| --- | --- | --- | --- | --- |
| SQLite, PGlite, PostgreSQL | 5 | 16 | 129 | 14 |
| Durable Object | 5 | 13 | 132 | 14 |
| Graph scope | 0 | 6 | 101 | 57 |
| Nicia | 0 | 6 | 21 | 137 |

### 1. Protocol reads

- **Negotiation:** add `text/markdown` and follow each route's default and tie order. With `Accept` absent, discovery
  and Show serve Markdown; `*/*` selects JSON; `/-/list` stays JSON.
- **Served contract:** remove `conformance/served/` and the `served` pin, and move `SPEC_REVISION` to the new pin.
- **Discovery:** the Markdown overview and the new descriptor, without `base` or the OpenAPI link. Scopes with a
  bearer token advertise `{"scheme":"Bearer","flow":"manual"}`. Only the root must be public, so decide per scope
  whether capabilities stay anonymous, as they are today.
- **Capabilities:** `{scope, basis}` with the Markdown features view. `types` and `operations` are always present.
- **Indexes:** serve both on every scope. Until phase 2 they are empty: `[]`, zero JSONL lines, or the empty message.
- **Show:** add `select`, `Link: rel="service"` and Markdown projection.
- **List:** a live walk in UTF-8 byte order that includes `sys/` resources. Replace `enumerate` on the store port with
  `list({after, limit})` and encode `orderKey` as UTF-8 hex. Add a property test that compares it with byte order for
  supplementary characters, at a page size of one.
- **Revisions:** array body and `Link: rel="next"`.
- **Changes:** add `lastInTransaction`, derived from the transaction's rows, and offer SSE with `Last-Event-ID`.
- **Metadata:** declare none by default. Let an embedder declare request and reply metadata, and refuse undeclared
  `BDP-Meta-*` headers with `400 invalid-parameter`.
- **CORS:** expose `Allow`, which we omit today, and drop the retired headers.
- **Remove:** `-/enumerate`. Unknown actions return 404; an optional intrinsic we don't offer yet returns `501`.
- **Old write routes stay until phase 3**, so `main` can always write. Deploy nothing between phases 1 and 3.

### 2. Installed packages and reflection

- **Installer:** read a package's YAML, resolve imports, aliases and inheritance, validate every signature, and publish
  the `Package` with all its members in one transaction. A failed installation leaves the previous one intact.
- **Where packages come from:** Model, Core and Stdlib come from the pinned bundle. Others are passed to
  `openBdpHandler` or the CLI. A stored package type with a missing definition stays readable and deletable.
- **Addresses:** `sys/packages/{package}` and `sys/packages/{package}/{member}`. The checker's `--read-calls` mode
  expects that path.
- **Unbuilt operations:** publish a member only once it can be called. If a package's closed member map forbids a partial
  installation, install Stdlib in phase 4 with limits and tighten them as later phases land.
- **Authorities:** take them from the pinned bundle. Because they change with each upstream build, reopening a scope
  after a re-pin must replace the installed descriptors. Add a test for this case.
- **Type validation:** a pure `BeadSchema` validator in `src/domain/`, covering constraints, refinements, required and
  read-only properties, and Markdown selectors. Property-test it against the JSON Schema in `set1.schema.json`.

### 3. Call and the Core writes

- **Call engine:** parse the `Request` and bind arguments by name. Refuse before dispatch, as a bare Problem, any
  unknown, missing, ill-typed or duplicate argument. Duplicates are compared after decoding JSON escapes.
  `JSON.parse` silently keeps the last one, so `src/parsing.ts` needs its own check. Apply declared defaults.
- **Formats:** negotiate from the signature. Markdown returns only a settled success. JSONL and SSE open with a
  `StreamStart`, then send items, then a final `Reply` with `value: null`.
- **Replies:** return `callId`, `cause` and `transaction`. A root call may use its `callId` as its `cause`, so `mintCause`
  can go. Refuse a Call of Core `show` before dispatch.
- **`create`:** resolve the type, honour `requestedId` (`exact` and `prefix`), and refuse an occupied or retired ID.
- **`update`:** `Edit<T>` for body and metadata, retyping, and `upsert` revival. Revival keeps the original `createdAt`
  and records `inception: "revive"`. `ifAbsent` requires `upsert` and excludes the other guards. Otherwise check
  `resource-not-found` or `resource-erased`, then `ifRevision`, then `precondition`, atomically at commit.
- **`delete`:** `DeleteResult`, `cascade` and `dryRun`, planned over a set of resources from the start.
- **Write registration:** dispatch `bdp.create`, `bdp.update` and `bdp.delete` to the nearest registered handler, and
  fail closed when one is missing.
- **Replay:** store the key record in the same transaction as the effect, with the operation binding, the arguments
  and caller context as sent, and the result.
  - Look the key up before validating against the current signature, so an upgrade can't turn a committed write into
    a `400`.
  - Return the original result, `callId`, `cause` and `transaction`, re-encoded for the new `Accept`.
  - A committed result we can't return is `503 committed-result-unavailable`. Storing it with the effect should make
    that unreachable.
- **The caller a key belongs to:** `authorize` only admits or refuses, so a token-protected scope has one caller. Bind
  keys and revision cursors to that fixed caller. A token digest would be wrong: rotating the token would turn a retry
  into a second write. An embedder whose `authorize` admits several callers needs a way to name them, so let it return a
  caller ID.
- **Aliases:** store Core `Alias` resources and advertise `scope.aliases`. An alias names one non-alias target in the
  same scope.
- **Provenance:** `channel-authenticated` for the service's own principals, `writer-supplied` for `Request.provenance`.
  Refuse service-only facts from the caller.
- **Models:** ResourceLifecycle gains revival, `ifAbsent` and multi-resource commits. CommitRace covers keyed Calls of
  any operation, conflicting reuse, recovery of the original `callId`, and two `ifAbsent` calls racing for one ID.

### 4. Filtered reads: Core `list`, Stdlib `query` and `count`

- **One evaluator:** `QueryExpr` (`all`, `any`, `not`, `cond`) over every Core condition. Core's flat filter is an `all`
  of `cond`. `via` waits for phase 6 and is advertised as `via: false` until then.
- **Order and projection:** `sort` by `FieldPath` with the specified order across JSON types, then `limit`, then
  `select`. Refuse a limit above `maxLimit`, and fail with `limit-exceeded` instead of truncating.
- **Formats:** JSON, Markdown, JSONL and SSE for both sequences.
- **Cost:** today every condition except type is checked row by row. Advertise only indexed paths in `filterFields` and
  `sortFields`, so a large scope can refuse an unindexed scan honestly. Measure before adding indexes.

### 5. Backup, restore and tracing

- **Export:** one JSONL file at one cut, for current state or history. Offer `continuation`, because a Durable Object
  can't hold a large response open. History records carry `transaction` and `current`.
- **Import:** current state with `created`, `updated` and `unchanged` counts, and faithful history restore that keeps
  revision tokens, links, timestamps and tombstones. Offer `dryRun`, all three conflict policies and `atomic`.
- **Restored tokens:** check whether our revision tokens can be stored verbatim from another provider. If anything
  derives meaning from the token, separate the two here.
- **Tracing:** `CallEnter` and `CallLeave` in a frame table that shares the scope's ordinals. Core writes are atomic, so
  a successful call writes its frames and changes in one transaction. A dispatched call that fails writes its two frames
  after the rollback; model a crash between the two.
- **Model:** a new Backup spec covering interruption, resumption, overlap and restart.

### 6. References, `via` and `graph`

Start only after checking what has changed upstream in graph since the pin.

- **Reference index:** at each commit, extract every declared reference from the body with its JSON Pointer, property
  path and target. Property-test it against a full rescan.
- **Managed relationships:** unique pairs, no self-links, no cycles, and refusal to retire a target that still has
  incoming managed links, all checked against the final state inside the commit.
- **`graph`:** breadth-first in both directions with `depth`, `edgeTypes` and the three selectors, refusing rather than
  truncating past `maxNodes`, `maxEdges` or `maxGraphDepth`. Compare TypeGraph's recursive traversal with a plain
  walk of the index, and keep whichever reads one snapshot and meets the visibility rules.
- **`via`:** enable it in `query`, `count` and `search`.
- **Graph scope:** its edges are already references, so serve `graph`, `query` and `count` there too.

### 7. Search

- **Lexical:** index text with TypeGraph full-text search, which every engine currently has switched off. A local probe
  on 20 December returned ranked hits on SQLite and PGlite. PostgreSQL and Durable Objects are untested.
- **Semantic and hybrid:** offer them only when the embedder supplies an embedding function. Otherwise advertise
  `modes: ["lexical"]`.
- **Consistency:** index within the commit, and apply `where` before ranking.

### 8. Annotation, Issue and Memory

- Install in that order, since Issue imports Annotation. Build the operations as handlers over the Core write path, so
  guards, replay and tracing apply to all of them.
- Use upstream's Issue suite (361 scenarios) as the external test. Upstream is also harvesting Beads OSS tests into it.
- **Blocked** until upstream publishes RC7 YAML for these packages ([#1115][yaml-issue]). Don't transcribe it by hand.

### Other implementations and deployment

- **Graph scope:** phase 1 reads, both indexes and a live `list` in UTF-8 order across kinds. Today it pages kind by
  kind, so its traversal changes. Publish its kinds as installed types in phase 2.
- **Nicia:** it can serve everything in the minimum except `list`. See decision 1.
- **`bd-playground`:** redeploy after phase 3 and after each later phase. Stores created before phase 3 hold UTF-16 order
  keys and old descriptors. See decision 2.

### External verification

Run the checks that apply at the end of each phase, starting with phase 1.

| Check | Covers | From phase |
| --- | --- | --- |
| `witness.discovery` | RC7 discovery and both indexes, given an independent list of installed IDs | 1 |
| `bdp-check` | List and framing. It is still RC6, and its closed descriptor schema fails a correct RC7 scope that requires a token. Record each expected difference. | 1 |
| `CALL.md` refusal profile | Keyed refusals, from a captured trace | 3 |
| `metadata/retention.py` cases | Replay, restart and expiry, ported to our HTTP suite | 3 |
| `recovery/` cases | Six restore cases and nine replication schedules, ported to our HTTP suite | 5 |
| Issue suite | The Issue package | 8 |

## Decisions

### Settled

- **Scope:** complete, not minimal, including Annotation, Issue and Memory as phase 8.
- **Source of signatures:** the published bundle.

### Still needed

1. **Nicia.** The minimum is now explicit: root, capabilities, types, operations, Show and List. *Recommend recording the
   gateway as non-conforming.* The Brain API can't enumerate uniquely addressable IDs, so it can't offer `list`. The
   ledger records this as a gap.
2. **Existing `bd-playground` stores.** *Recommend deleting and recreating them* instead of writing a migration. This
   destroys their data, so confirm before the phase 3 deployment.
3. **Replay-key retention.** *Recommend keeping keys for the life of the scope.* It satisfies the seven-day minimum and
   needs no sweep. Each keyed call then stores its result permanently.

Markdown for an informal type is a question for upstream, not a blocker: we will render front matter only.

Upstream items, settled and open, are tracked in [upstream-feedback.md](./upstream-feedback.md#open-upstream-items).

[main]: https://github.com/gastownhall/bdp/tree/b90946c40ce6e007353b3f1c3415de1852d59c9d
[rc6]: https://github.com/gastownhall/bdp/tree/18a819a4
[protocol]: https://github.com/gastownhall/bdp/blob/b90946c4/specs/src/protocol.lumen.md
[core]: https://github.com/gastownhall/bdp/blob/b90946c4/specs/src/packages/core/core.lumen.md
[wire]: https://github.com/gastownhall/bdp/blob/b90946c4/specs/src/packages/core/wire.lumen.md
[model]: https://github.com/gastownhall/bdp/blob/b90946c4/specs/src/packages/model/model.lumen.md
[set1]: https://github.com/gastownhall/bdp/tree/b90946c4/specs/generated/set1
[bundle-pr]: https://github.com/gastownhall/bdp/pull/1040
[metadata-pr]: https://github.com/gastownhall/bdp/pull/1004
[yaml-issue]: https://github.com/gastownhall/bdp/issues/1115
