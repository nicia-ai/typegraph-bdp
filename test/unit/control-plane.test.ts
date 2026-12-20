import { randomUUID } from "node:crypto";

import { describe, expect, it } from "vitest";
import { z } from "zod";

import { resourceSchema } from "../../src/contracts.ts";
import { bodyOf, expectProblem } from "./http-fixture.ts";
import {
  CREATE_PATH,
  createControlPlaneRuntime,
  createNote,
  createStore,
  expectReplyHeaders,
  listenDuringSuite,
  nodeFetch,
  schemaDamage,
  storeClient,
  withRuntime,
} from "./worker-runtime.ts";

const SERVICE_URL = "https://worker.example.test/bdp/";
const STORES_URL = `${SERVICE_URL}stores`;
const TOKEN = "control-plane-test-token-0123456789abcdef";
const BEARER_STORE = JSON.stringify({ authentication: "bearer-token" });
const UUID =
  "[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
const endpointPattern = new RegExp(`^${SERVICE_URL}(${UUID})/$`, "u");
const invalidParameter = { status: 400, code: "invalid-parameter" } as const;
const JSON_ACCEPT = { headers: { accept: "application/json" } };
const descriptorSchema = z.looseObject({
  links: z.looseObject({ serviceMeta: z.string() }),
});
const gone = { status: 404, code: "resource-not-found" } as const;
const storeRequest = (body: string): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body,
});

async function expectBearerRefusal(response: Response): Promise<void> {
  expect(response.headers.get("www-authenticate")).toMatch(/^Bearer/u);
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
        await nodeFetch(runtime.fetch, refusedToken)(`${endpoint}-/list`),
      );
    // The descriptor answers anyone; a protected capabilities document
    // challenges, as RC7's service-descriptor-root allows.
    expect((await nodeFetch(runtime.fetch)(endpoint)).status).toBe(200);
    await expectBearerRefusal(
      await nodeFetch(runtime.fetch)(`${endpoint}sys/capabilities`),
    );
    expect(
      (await nodeFetch(runtime.fetch, token)(`${endpoint}sys/capabilities`))
        .status,
    ).toBe(200);
    const discovery = await nodeFetch(runtime.fetch, token)(
      endpoint,
      JSON_ACCEPT,
    );
    expect(await bodyOf(discovery, descriptorSchema)).toMatchObject({
      links: { serviceMeta: `${endpoint}sys/capabilities` },
    });

    const first = await openStore();
    const second = await openStore();
    expect(first.endpoint).not.toBe(second.endpoint);
    expect(first.token).not.toBe(second.token);
    expect(
      (await first.send(CREATE_PATH, createNote("isolated", { store: 1 })))
        .status,
    ).toBe(200);
    expect((await first.send("isolated")).status).toBe(200);
    await expectProblem(await second.send("isolated"), gone);
  });

  it("serves an unauthenticated store to any client", async () => {
    const { endpoint } = await createStore(authorized, {
      serviceUrl: SERVICE_URL,
      authentication: "unauthenticated",
    });
    expect(
      (
        await anonymous(
          `${endpoint}${CREATE_PATH}`,
          createNote("open/note", { open: true }),
        )
      ).status,
    ).toBe(200);
    const read = await anonymous(`${endpoint}open/note`, JSON_ACCEPT);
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
    expect(
      (await store.send(CREATE_PATH, createNote("doomed", {}))).status,
    ).toBe(200);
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
      `${randomUUID()}/-/changes`,
      "not-a-store/",
    ])
      await expectProblem(await anonymous(`${SERVICE_URL}${path}`), gone, path);
  });

  // The control plane's own replies and those of each store's object.
  it("answers every reply kind with CORS and a strong, untransformed ETag", async () => {
    const { id: doomed } = await openStore();
    const { endpoint, send } = await openStore();
    const read = await send("sys/capabilities", {
      headers: { "accept-encoding": "gzip, br" },
    });
    expect(read.headers.get("etag")).toMatch(/^"[\w-]{43}"$/u);
    const unknownStore = `${SERVICE_URL}${randomUUID()}/`;
    const plain = (init: RequestInit = {}): RequestInit => init;
    for (const [label, reply, status] of [
      ["store read", read, 200],
      ["store absent", await send("edge/absent", plain()), 404],
      [
        "store anonymous",
        await anonymous(`${endpoint}-/changes`, plain()),
        401,
      ],
      ["store discovery", await anonymous(endpoint, plain()), 200],
      [
        "store preflight",
        await anonymous(endpoint, plain({ method: "OPTIONS" })),
        204,
      ],
      ["unknown store", await anonymous(unknownStore, plain()), 404],
      [
        "unknown store preflight",
        await anonymous(unknownStore, plain({ method: "OPTIONS" })),
        204,
      ],
      [
        "store creation",
        await authorized(STORES_URL, {
          ...storeRequest(BEARER_STORE),
          headers: { "content-type": "application/json" },
        }),
        201,
      ],
      [
        "anonymous creation",
        await anonymous(STORES_URL, plain({ method: "POST" })),
        401,
      ],
      ["store listing", await authorized(STORES_URL, plain()), 405],
      [
        "collection preflight",
        await anonymous(STORES_URL, plain({ method: "OPTIONS" })),
        204,
      ],
      [
        "deletion",
        await authorized(
          `${STORES_URL}/${doomed}`,
          plain({ method: "DELETE" }),
        ),
        204,
      ],
      [
        "unknown deletion",
        await authorized(
          `${STORES_URL}/${randomUUID()}`,
          plain({ method: "DELETE" }),
        ),
        404,
      ],
      ["unrouted", await authorized(`${SERVICE_URL}elsewhere`, plain()), 404],
      [
        "outside the service",
        await authorized(new URL("/elsewhere", SERVICE_URL).href, plain()),
        404,
      ],
    ] as const) {
      expect({ label, status: reply.status }).toStrictEqual({ label, status });
      expectReplyHeaders(reply, label);
    }
  });

  it("answers 503 for a store that cannot open, retries the open on each request, and still deletes it", async () => {
    const store = await openStore();
    expect(
      (await store.send(CREATE_PATH, createNote("kept", { kept: true })))
        .status,
    ).toBe(200);
    const schema = await schemaDamage(runtime, {
      className: "BdpStoreObject",
      name: store.id,
    });

    await schema.damage();
    for (const reply of [
      await store.send("kept"),
      await anonymous(`${store.endpoint}kept`),
    ]) {
      expect(reply.headers.get("retry-after")).toBe("5");
      expectReplyHeaders(reply);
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
    const recovered = await store.send("kept", JSON_ACCEPT);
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
            { method: "POST" },
          );
          expect(response.status).toBe(500);
          expect(response.headers.get("content-type")).toBe(
            "application/problem+json",
          );
          expectReplyHeaders(response);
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
        const discovery = await nodeFetch(runtime.fetch)(
          store.endpoint,
          JSON_ACCEPT,
        );
        expect(await bodyOf(discovery, descriptorSchema)).toMatchObject({
          links: { serviceMeta: `${store.endpoint}sys/capabilities` },
        });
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
