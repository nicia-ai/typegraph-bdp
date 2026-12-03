# Nicia Brain point reads

The gateway binds one BDP scope to one Nicia Brain and uses a Brain key with the `read` capability. At startup,
`GET /v1/brains/{handle}` checks that the key reaches the configured opaque Brain ID. Keep that ID in the scope address
when rotating the key. Give a replacement Brain a new scope address, even if it takes over the old handle.

| BDP surface | Nicia behavior |
| --- | --- |
| Current point read | `GET /v1/brains/{handle}/records/{id}` reads the full record and commits a Brain receipt. The resource uses the bare lowercase kebab record ID and the ad hoc type `nicia/record`. |
| Record and read context | `body` carries the served fields, links, and governance annotations. `metadata.nicia` carries the receipt ID, staged count, and warnings for that read. A null `staged` means Nicia could not count staged changes. |
| Unavailable record | An upstream `404` maps to the same `resource-not-found` response for a missing record or an inaccessible Brain. |
| Ambiguous record address | Nicia `409` means multiple records share the slug. The gateway fails the read without choosing a record. |
| Revisions and identity | The scope advertises `unversioned` and `reusable`. A record ID follows its current occupant and can resolve to a different record after deletion and recreation. |

The Brain receipt is a consumption record. A caller with the appropriate Nicia credential can inspect it through
`GET /v1/brains/{handle}/receipts/{receiptId}`. The gateway omits the Brain's optimistic concurrency token and does
not mint BDP revisions or expose the receipt endpoint.

## List capability gap

`POST /v1/brains/{handle}/query` is a receipted, paginated Brain read. It omits `fields.body` and can return multiple
records that share a slug. Point reads, by contrast, require an unambiguous bare slug and include `fields.body`.
The gateway omits list until it can enumerate uniquely addressable IDs and return the same full representations as
point reads. An acceptance fixture should enumerate a policy with prose and a pair of records with a shared slug
across page boundaries, then resolve each listed ID individually under the same read credential and verify the full
record and receipt.

The adapter tests use Brain response fixtures. To verify against an authorized disposable Brain, start the
gateway using the [README](../README.md) and probe a known record slug with the gateway's bearer token.

```bash
BDP_PROBE_TOKEN="$BDP_TOKEN" node scripts/probe-bdp-core.mjs "$BDP_BASE_URL" "$record_slug"
```

Check the receipt ID in the returned resource's `metadata.nicia.receipt` against the Brain receipt endpoint.
Startup identity verification uses the public Brain response's transitional opaque `id` field.
