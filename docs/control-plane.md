# Control plane

The control plane is a Cloudflare Worker that hosts any number of stores. Each store is a versioned BDP scope in its
own SQLite-backed Durable Object. A store is created and deleted through the control plane and then used over BDP
like any other scope. To run a single scope, use the [standalone Worker](../README.md#run-a-scope-on-cloudflare-workers)
instead.

`src/control-plane/` holds the control plane, and it is the only code that uses Hono. Stores are served by the same
`createBdpHandler` as every other scope.

## Routes

| Route | Authorized by | Reply |
| --- | --- | --- |
| `POST <service URL>stores` | `BDP_TOKEN` | `201` with the new store, or `503` when it could not be opened |
| `DELETE <service URL>stores/<store ID>` | `BDP_TOKEN` | `204`, or `404` for a store that does not exist |
| `<service URL><store ID>/…` | The store's own authentication | The store's BDP scope |

`BDP_SERVICE_URL` is the service's own URL. Its path may be any path, and routes are matched below it. `BDP_TOKEN` is
the control plane's secret, a bearer token of at least 32 characters. Errors are RFC 9457 problems, like every BDP
error.

## Create a store

The request names how the store admits requests:

| `authentication` | Store requests |
| --- | --- |
| `"unauthenticated"` | Admitted from any client |
| `"bearer-token"` | Admitted with `Authorization: Bearer <token>`, using the token minted for the store |

```bash
curl -i -H "Authorization: Bearer $BDP_TOKEN" "${BDP_SERVICE_URL}stores" \
  --json '{"authentication":"bearer-token"}'
# 201 Created
# Location: <service URL><store ID>/
# Cache-Control: no-store, no-transform
# {"id":"<store ID>","endpoint":"<service URL><store ID>/","authentication":"bearer-token","token":"<store token>"}
```

The store token appears in that reply and nowhere else. The store keeps only its SHA-256 digest, and `BDP_TOKEN` does
not open the store. A request without a known `authentication`, or with any other member, answers `400`.

A store's database is opened before its record is written. If the open fails, everything it wrote is erased and the
request answers `503` with `Retry-After`; nothing is left behind, so retry the request, which creates a new store.

Use the endpoint as the scope URL in every BDP request. A store keeps its endpoint and its authentication for good:

```bash
curl --fail-with-body -H "Authorization: Bearer $token" "${endpoint}sys/packages/core/create/-/call" \
  --json '{"arguments":{"type":"note","body":{"title":"First note"},"requestedId":{"kind":"exact","value":"demo-1"}}}'
curl --fail-with-body -i -H "Authorization: Bearer $token" "${endpoint}demo-1"
```

A store ID the control plane never created, or has deleted, answers `404` to any client.

A store whose database cannot open, for example after a release it cannot read, answers every request with a `503`
`temporarily-unavailable` problem and `Retry-After`. Each request retries the open, so the store serves again as soon
as it can open. It can still be deleted.

## Delete a store

Deleting a store erases its record and everything in it, including its revision history and change log, whether or
not the store could open. It cannot be undone.

```bash
curl -i -X DELETE -H "Authorization: Bearer $BDP_TOKEN" "${BDP_SERVICE_URL}stores/$id"
# 204 No Content
```

## Run it locally

```bash
cp .dev.vars.example .dev.vars
pnpm dev:control-plane
BDP_TOKEN=$(sed -n 's/^BDP_TOKEN=//p' .dev.vars)
created=$(curl -s -H "Authorization: Bearer $BDP_TOKEN" http://localhost:8787/stores \
  --json '{"authentication":"bearer-token"}')
id=$(jq -r .id <<<"$created")
endpoint=$(jq -r .endpoint <<<"$created")
token=$(jq -r .token <<<"$created")
curl --fail-with-body -H "Authorization: Bearer $token" "${endpoint}sys/packages/core/create/-/call" \
  --json '{"arguments":{"type":"note","body":{"title":"First note"},"requestedId":{"kind":"exact","value":"demo-1"}}}'
BDP_PROBE_TOKEN=$token node scripts/probe-bdp-core.mjs "$endpoint" demo-1
```

## Deploy

`wrangler.control-plane.jsonc` deploys to the Nicia AI account, with
`https://bd-playground.nicia-ai.workers.dev/` as the service URL. Set the token as a secret before the
first deploy:

```bash
pnpm exec wrangler secret put BDP_TOKEN -c wrangler.control-plane.jsonc
pnpm deploy:control-plane
```

A release that moves to another BDP contract does not read stores an earlier one wrote, and no migration is provided.
RC8.1.3 is such a release. Delete every existing store through the control plane after deploying it, then create new
ones; deletion works whether or not a store can open. The playground's stores are disposable.

The control plane routes a store's requests to its object before authorizing them, because only the object knows
the store's authentication. A request for a store ID that does not exist therefore reaches an empty object, which
answers `404`. A store that cannot open does not know its authentication either, so it answers `503` to any client.

## Store lifecycle

Each store object follows the [store lifecycle](../src/domain/store-lifecycle.ts), a pure transition whose effects
the [store shell](../src/control-plane/store-shell.ts) carries out over the object's storage. The lifecycle and shell
are modeled in [TLA+](../specs/StoreLifecycle.tla), with evictions between storage calls, and registered in the
[state machines](./state-machines.md#control-plane-store).
