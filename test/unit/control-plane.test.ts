import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";
import { z } from "zod";

import { resourceSchema } from "../../src/contracts.ts";
import { bodyOf, expectProblem, invalidParameter } from "./conformance-wire.ts";
import {
  createControlPlaneRuntime,
  createStore,
  expectReplyHeaders,
  listenDuringSuite,
  nodeFetch,
  putNote,
  schemaDamage,
  storeClient,
  withRuntime,
} from "./worker-runtime.ts";

const SERVICE_URL = "https://worker.example.test/bdp/";
const STORES_URL = `${SERVICE_URL}stores`;
const TOKEN = "control-plane-test-token-0123456789abcdef";
const BEARER_STORE = JSON.stringify({ authentication: "bearer-token" });
const VENDORED_OPENAPI = readFileSync(
  new URL("../../conformance/upstream/core.openapi.json", import.meta.url),
  "utf8",
);
const UUID =
  "[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
const endpointPattern = new RegExp(`^${SERVICE_URL}(${UUID})/$`, "u");
const UUID_PATTERN = new RegExp(`^${UUID}$`, "u");
const TRACED_CAUSE = "traced-cause";
const traced = { "BDP-Cause": TRACED_CAUSE };
const gone = { status: 404, code: "resource-not-found" } as const;
const storeRequest = (body: string): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body,
});

async function expectBearerRefusal(response: Response): Promise<void> {
  expect(response.headers.get("www-authenticate")).toBe("Bearer");
  await expectProblem(response, { status: 401, code: "unauthenticated" });
}

describe("control plane Worker", () => {
  const runtime = listenDuringSuite(
    createControlPlaneRuntime({ serviceUrl: SERVICE_URL, token: TOKEN }),
  );
  // Every request takes the deployed path through the Worker's fetch handler.
  const anonymous = nodeFetch(runtime.fetch);
  const authorized = nodeFetch(runtime.fetch, TOKEN);
  const openStore = async () => {
    const store = await createStore(authorized, {
      serviceUrl: SERVICE_URL,
      authentication: "bearer-token",
    });
    if (store.authentication !== "bearer-token")
      throw new TypeError(`Created a ${store.authentication} store`);
    const client = storeClient(runtime.fetch, store);
    return {
      ...store,
      send: (path: string, init?: RequestInit): Promise<Response> =>
        client(new URL(path, store.endpoint).href, init),
    };
  };
  const persistedObjects = async (): Promise<number> =>
    (await runtime.getWorker().listDurableObjectIds("BdpStoreObject")).length;

  it("creates each bearer-token store at an endpoint of its own, admitting only the token minted for it", async () => {
    const created = await authorized(STORES_URL, storeRequest(BEARER_STORE));
    expect(created.status).toBe(201);
    expect(created.headers.get("cache-control")).toMatch(/\bno-store\b/u);
    const { id, endpoint, token } = await bodyOf(
      created.clone(),
      z.strictObject({
        id: z.string(),
        endpoint: z.string(),
        authentication: z.literal("bearer-token"),
        token: z.string(),
      }),
    );
    expect(endpointPattern.exec(endpoint)?.[1]).toBe(id);
    expect(created.headers.get("location")).toBe(endpoint);

    const other = await openStore();
    for (const refusedToken of [undefined, TOKEN, other.token])
      await expectBearerRefusal(
        await nodeFetch(runtime.fetch, refusedToken)(`${endpoint}-/enumerate`),
      );
    // Discovery and the capabilities document answer without credentials.
    for (const path of ["", "sys/capabilities"])
      expect(
        (await nodeFetch(runtime.fetch)(`${endpoint}${path}`)).status,
      ).toBe(200);
    const client = nodeFetch(runtime.fetch, token);
    const discovery = await client(endpoint);
    expect(discovery.status).toBe(200);
    expect(
      await bodyOf(discovery, z.looseObject({ base: z.string() })),
    ).toMatchObject({ base: endpoint });
    const openapi = await client(`${endpoint}bdp/openapi`);
    expect(openapi.status).toBe(200);
    expect(await openapi.text()).toBe(VENDORED_OPENAPI);

    const first = await openStore();
    const second = await openStore();
    expect(first.endpoint).not.toBe(second.endpoint);
    expect(first.token).not.toBe(second.token);
    expect((await first.send("isolated", putNote({ store: 1 }))).status).toBe(
      200,
    );
    expect((await first.send("isolated")).status).toBe(200);
    await expectProblem(await second.send("isolated"), gone);
  });

  it("serves an unauthenticated store to any client", async () => {
    const { endpoint } = await createStore(authorized, {
      serviceUrl: SERVICE_URL,
      authentication: "unauthenticated",
    });
    const note = `${endpoint}open/note`;
    expect((await anonymous(note, putNote({ open: true }))).status).toBe(200);
    const read = await anonymous(note);
    expect((await bodyOf(read, resourceSchema)).body).toStrictEqual({
      open: true,
    });
  });

  // Local workerd keeps a file for every object it starts, so a store created
  // by a refused request would show up here.
  it("creates no store for an unauthorized request or one without a known authentication", async () => {
    const before = await persistedObjects();
    await expectBearerRefusal(
      await anonymous(STORES_URL, storeRequest(BEARER_STORE)),
    );
    const listing = await authorized(STORES_URL);
    expect(listing.headers.get("allow")).toBe("OPTIONS, POST");
    await expectProblem(listing, {
      status: 405,
      code: "capability-not-supported",
    });
    await expectProblem(await authorized(STORES_URL, storeRequest("")), {
      status: 400,
      code: "malformed-request",
    });
    for (const body of [
      {},
      { authentication: "basic" },
      { authentication: "bearer-token", token: "chosen-by-caller" },
    ])
      await expectProblem(
        await authorized(STORES_URL, storeRequest(JSON.stringify(body))),
        invalidParameter,
        JSON.stringify(body),
      );
    expect(await persistedObjects()).toBe(before);
  });

  it("deletes a store and everything in it, for the service token only, leaving it unknown like a store never created", async () => {
    const store = await openStore();
    expect((await store.send("doomed", putNote({}))).status).toBe(200);
    const storeUrl = `${STORES_URL}/${store.id}`;
    for (const refusedToken of [undefined, store.token])
      await expectBearerRefusal(
        await nodeFetch(runtime.fetch, refusedToken)(storeUrl, {
          method: "DELETE",
        }),
      );
    const read = await authorized(storeUrl);
    expect(read.headers.get("allow")).toBe("OPTIONS, DELETE");
    await expectProblem(read, {
      status: 405,
      code: "capability-not-supported",
    });

    const deleted = await authorized(storeUrl, { method: "DELETE" });
    expect(deleted.status).toBe(204);
    await expectProblem(await store.send("doomed"), gone);
    await runtime
      .getWorker()
      .evictDurableObject("BdpStoreObject", { name: store.id });
    await expectProblem(await store.send(""), gone);
    for (const url of [
      storeUrl,
      `${STORES_URL}/${randomUUID()}`,
      `${STORES_URL}/not-a-store`,
    ])
      await expectProblem(await authorized(url, { method: "DELETE" }), gone);
    // A missing store's endpoint answers without asking for credentials.
    for (const path of [
      `${randomUUID()}/`,
      `${randomUUID()}/sys/changes`,
      "not-a-store/",
    ])
      await expectProblem(await anonymous(`${SERVICE_URL}${path}`), gone, path);
  });

  // The control plane's own replies and those of each store's object.
  it("answers every reply kind with CORS, the caller's cause and a strong, untransformed ETag", async () => {
    const { id: doomed } = await openStore();
    const { endpoint, send } = await openStore();
    const read = await send("sys/capabilities", {
      headers: { ...traced, "accept-encoding": "gzip, br" },
    });
    const { id } = await bodyOf(read.clone(), resourceSchema);
    expect(read.headers.get("etag")).toBe(`"${String(id.rev)}"`);
    const unknownStore = `${SERVICE_URL}${randomUUID()}/`;
    const withCause = (init: RequestInit = {}): RequestInit => ({
      ...init,
      headers: traced,
    });
    for (const [label, reply, status] of [
      ["store read", read, 200],
      ["store absent", await send("edge/absent", withCause()), 404],
      [
        "store anonymous",
        await anonymous(`${endpoint}sys/changes`, withCause()),
        401,
      ],
      ["store discovery", await anonymous(endpoint, withCause()), 200],
      [
        "store preflight",
        await anonymous(endpoint, withCause({ method: "OPTIONS" })),
        204,
      ],
      ["unknown store", await anonymous(unknownStore, withCause()), 404],
      [
        "unknown store preflight",
        await anonymous(unknownStore, withCause({ method: "OPTIONS" })),
        204,
      ],
      [
        "store creation",
        await authorized(STORES_URL, {
          ...storeRequest(BEARER_STORE),
          headers: { "content-type": "application/json", ...traced },
        }),
        201,
      ],
      [
        "anonymous creation",
        await anonymous(STORES_URL, withCause({ method: "POST" })),
        401,
      ],
      ["store listing", await authorized(STORES_URL, withCause()), 405],
      [
        "collection preflight",
        await anonymous(STORES_URL, withCause({ method: "OPTIONS" })),
        204,
      ],
      [
        "deletion",
        await authorized(
          `${STORES_URL}/${doomed}`,
          withCause({ method: "DELETE" }),
        ),
        204,
      ],
      [
        "unknown deletion",
        await authorized(
          `${STORES_URL}/${randomUUID()}`,
          withCause({ method: "DELETE" }),
        ),
        404,
      ],
      [
        "unrouted",
        await authorized(`${SERVICE_URL}elsewhere`, withCause()),
        404,
      ],
      [
        "outside the service",
        await authorized(new URL("/elsewhere", SERVICE_URL).href, withCause()),
        404,
      ],
    ] as const) {
      expect({ label, status: reply.status }).toStrictEqual({ label, status });
      expectReplyHeaders(reply, { cause: TRACED_CAUSE, label });
    }
  });

  // A control route reads BDP-Cause as a store's handler does, so a cause the
  // store would refuse is refused before any store is created.
  it("refuses a malformed cause on every control and missing-store reply as a store does", async () => {
    const malformed = { "BDP-Cause": "first,second" };
    const before = await persistedObjects();
    const create = await authorized(STORES_URL, {
      ...storeRequest(BEARER_STORE),
      headers: { "content-type": "application/json", ...malformed },
    });
    expect(await persistedObjects()).toBe(before);
    for (const refused of [
      create,
      await authorized(`${STORES_URL}/${randomUUID()}`, {
        method: "DELETE",
        headers: malformed,
      }),
      await anonymous(`${SERVICE_URL}${randomUUID()}/`, { headers: malformed }),
      await authorized(`${SERVICE_URL}elsewhere`, { headers: malformed }),
    ]) {
      expect(refused.headers.get("bdp-cause")).toMatch(UUID_PATTERN);
      await expectProblem(refused, invalidParameter);
    }
    const store = await openStore();
    await expectProblem(
      await store.send("", { headers: malformed }),
      invalidParameter,
    );
  });

  it("answers 503 for a store that cannot open, retries the open on each request, and still deletes it", async () => {
    const store = await openStore();
    expect((await store.send("kept", putNote({ kept: true }))).status).toBe(
      200,
    );
    const schema = await schemaDamage(runtime, {
      className: "BdpStoreObject",
      name: store.id,
    });

    await schema.damage();
    const whileFailed = { headers: { "BDP-Cause": "while-failed" } };
    for (const reply of [
      await store.send("kept", whileFailed),
      await anonymous(`${store.endpoint}kept`, whileFailed),
    ]) {
      expect(reply.headers.get("retry-after")).toBe("5");
      expectReplyHeaders(reply, { cause: "while-failed" });
      expect(await reply.clone().json()).toStrictEqual({
        type: "tag:bdp.dev,2026:problem/temporarily-unavailable",
        code: "temporarily-unavailable",
        title: "temporarily unavailable",
        status: 503,
        retry: "after-delay",
      });
      await expectProblem(reply, {
        status: 503,
        code: "temporarily-unavailable",
      });
    }
    const preflight = await anonymous(store.endpoint, { method: "OPTIONS" });
    expect(preflight.status).toBe(204);

    // The next request after the database is repaired opens the store.
    await schema.repair();
    const recovered = await store.send("kept");
    expect((await bodyOf(recovered, resourceSchema)).body).toStrictEqual({
      kept: true,
    });

    await schema.damage();
    await expectProblem(await store.send("kept"), {
      status: 503,
      code: "temporarily-unavailable",
    });
    const deleted = await authorized(`${STORES_URL}/${store.id}`, {
      method: "DELETE",
    });
    expect(deleted.status).toBe(204);
    await expectProblem(await store.send("kept"), gone);
    await runtime
      .getWorker()
      .evictDurableObject("BdpStoreObject", { name: store.id });
    await expectProblem(await store.send("kept"), gone);
  });

  it.each([
    ["is not a bearer token", "not a bearer token but long enough to pass"],
    ["is shorter than 32 characters", "short-but-valid-b64token"],
  ])(
    "answers a 500 problem without detail when BDP_TOKEN %s",
    async (_case, token) => {
      await withRuntime(
        createControlPlaneRuntime({ serviceUrl: SERVICE_URL, token }),
        async (misconfigured) => {
          const response = await nodeFetch(misconfigured.fetch, token)(
            STORES_URL,
            { method: "POST", headers: { "BDP-Cause": "misconfigured" } },
          );
          expect(response.status).toBe(500);
          expect(response.headers.get("content-type")).toBe(
            "application/problem+json",
          );
          expectReplyHeaders(response, { cause: "misconfigured" });
          expect(await response.json()).toStrictEqual({
            type: "about:blank",
            title: "Internal Server Error",
            status: 500,
          });
        },
      );
    },
  );
});

// A service path is matched as a prefix, never read as route syntax, however
// it is spelled.
describe("control plane service URL", () => {
  it.each([
    "https://paths.example.test/",
    "https://paths.example.test/a%20b/",
    "https://paths.example.test/bdp-é/",
    "https://paths.example.test/:store/",
  ])("serves stores below %s and nothing outside it", async (serviceUrl) => {
    const service = new URL(serviceUrl).href;
    await withRuntime(
      createControlPlaneRuntime({ serviceUrl, token: TOKEN }),
      async (runtime) => {
        const authorized = nodeFetch(runtime.fetch, TOKEN);
        const store = await createStore(authorized, {
          serviceUrl: service,
          authentication: "unauthenticated",
        });
        expect(store.endpoint).toBe(`${service}${store.id}/`);
        const discovery = await nodeFetch(runtime.fetch)(store.endpoint);
        expect(discovery.status).toBe(200);
        expect(
          await bodyOf(discovery, z.looseObject({ base: z.string() })),
        ).toMatchObject({ base: store.endpoint });
        const outside = new URL("/elsewhere/", service).href;
        for (const path of ["stores", `${store.id}/`])
          await expectProblem(
            await authorized(new URL(path, outside).href, {
              method: path === "stores" ? "POST" : "GET",
            }),
            gone,
            path,
          );
        const deleted = await authorized(`${service}stores/${store.id}`, {
          method: "DELETE",
        });
        expect(deleted.status).toBe(204);
      },
    );
  });
});
