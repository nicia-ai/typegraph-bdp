# Nicia Brains over BDP

The gateway binds one BDP scope to one Nicia Brain through the Brain's public API. At startup,
`GET /v1/brains/{handle}` checks that the Brain key reaches the configured opaque Brain ID. Keep that ID in the scope
address when rotating the key. Give a replacement Brain a new scope address, even if it takes over the old handle.

The key's capabilities decide what works: `read` for Show and List, `write` for the Core writes and `propose`, and
`review` to see, approve, reject and apply proposals.

## Records

| BDP surface | Nicia behavior |
| --- | --- |
| Resource | A record is a `Record` of the scope's `nicia` package. Its ID is the bare record ID: lowercase words joined by hyphens. |
| Body | `kind`, `label`, `fields` and `links` can be written. Prose is `fields.body`. Everything else, such as `validity` and `evidence`, is read-only. |
| Show | `GET /v1/brains/{handle}/records/{id}`. `metadata.nicia` carries the receipt ID, staged count and warnings of that read. A null `staged` means Nicia could not count staged changes. |
| List | `POST /v1/brains/{handle}/query` with prose included, in ascending ID order, up to 2,000 matches at once, together with the waiting proposals and the installed descriptors. Every record is what Show serves, under the receipt of the page that read it. |
| Revisions and identity | The scope advertises `unversioned` and `reusable`. A record ID follows its current occupant and can resolve to a different record after deletion and recreation. |

Every read commits a receipt, so two reads of one unchanged record differ in `metadata.nicia` and have different
ETags. A caller with the appropriate Nicia credential can inspect a receipt through
`GET /v1/brains/{handle}/receipts/{receiptId}`.

An older Brain may hold two records with one ID. Show of that ID and a List that reaches it fail rather than choose.

## Writes

Core `create`, `update` and `delete` each send one conditional request for one record. The gateway reads the record,
evaluates the Call's guards and edit over it, and writes only if the record is still what it read. If another write
came first, nothing was written, and the Call runs again over the new state, four times at most.

- A merge follows Core: it replaces each body property it names whole. To change one field and keep the others, use a
  `jsonpatch` edit such as `replace /fields/tier`.
- Only what differs is sent. A field value can be a string, a number, a boolean, null or a list of strings.
- A record cannot lose its `kind` or `label`, and `metadata` cannot be written.
- `ifRevision` answers `501 capability-not-supported`, since the scope has no revisions. `precondition` and `ifAbsent`
  work.
- After a write, the gateway reads the record back. If another write has replaced it by then, the reply is
  `committed-result-unavailable`: the write landed, but its result cannot be shown.

**A write that would wait for review is refused** with `forbidden`, and nothing is left waiting. The detail names
`sys/packages/nicia/propose`. The gateway asks for this on every write with `review=refuse`, which the Brain's API
must support. Against an API that holds the write anyway, the reply is `upstream-failure` and names the change left
waiting, never a success.

Core `list`, `export` and `import` and the Stdlib operations are not offered, since each would read or replace the
whole Brain. Use the List intrinsic. Core `revisions` and `changes` are not offered either, since a Brain serves no
history.

## Proposals

| Operation | Effect |
| --- | --- |
| `nicia/propose` | Takes exactly one of `create`, `update` and `delete`, holding the arguments of that Core operation. Leaves the write waiting for review whatever the policy says (`review=required`), and returns the proposal's reference. |
| `nicia/approve`, `nicia/reject` | Decide a proposal. The Brain's policy says whether this key may. `reject` takes a `reason`. |
| `nicia/apply` | Makes an approved edit. Fails with `precondition-failed` if the record has changed since it was proposed. |

A `Proposal` is an ordinary resource with ID `proposals/{changeId}`. It shows the exact edit and the state it was
made against, and every change waiting in the Brain's review appears as one, however it was proposed. It is gone once
it is applied or rejected. A key without `review` can propose, but Show answers `resource-not-found` for the proposal
and List leaves it out.

## Idempotency keys

`NICIA_REPLY_LOG` names a SQLite file that keeps the reply each key earned for at least seven days. Without it, a Call
that carries a key is refused with `501`. The Brain commits outside that file, so a key is claimed before the write and
settled after it. If the gateway is cut off in between, later uses of the key answer `outcome-unknown`:
read the record to see whether the write landed. [Reply claim model](./state-machines.md#nicia-reply-claim)

## Known gaps

The gateway is not ready to serve a real Brain.

- **Some valid records are refused.** Reads are parsed strictly, and the Brain's API has gained response members and
  warning kinds since the gateway was written. A response that carries one fails with `upstream-failure`, and one such
  record fails a List that reaches it.
- **Supplied provenance is dropped.** The scope declares `provenance: false`, so it must refuse a Call that carries
  caller provenance. It performs the write and discards the evidence.
- **A late window of a List is slow.** One List holds at most 2,000 resources, which the scope advertises as
  `maxResultSize`, and `orderById` with `afterId` reaches the rest. The Brain's pages always start at its first record,
  so each window reads every record before it.
- **A List is not one snapshot of the Brain.** It is read 25 records at a time, so a write in between can give a result
  that never existed.
- **One generic type.** Every record is a `Record`. A client that expects the Issue, Memory or Annotation packages
  cannot use a Brain.
- **No hosted gateway.** One process serves one Brain, and its reply log is a local file.

## Verify against a Brain

The adapter tests use a simulated Brain. To verify against an authorized disposable Brain, start the gateway using the
[README](../README.md) and probe a known record ID with the gateway's bearer token.

```bash
BDP_PROBE_TOKEN="$BDP_TOKEN" node scripts/probe-bdp-core.mjs "$BDP_BASE_URL" "$record_id"
```

Check the receipt ID in the returned resource's `metadata.nicia.receipt` against the Brain receipt endpoint.
Startup identity verification uses the public Brain response's transitional opaque `id` field.
