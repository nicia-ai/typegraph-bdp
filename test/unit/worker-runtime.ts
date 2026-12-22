import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, expect } from "vitest";
import {
  createTestHarness,
  experimental_readRawConfig,
  type TestHarness,
} from "wrangler";
import { z } from "zod";

import { parseJsonWith } from "../../src/parsing.ts";
import { requireDefined } from "../../src/result.ts";

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));

// Dispatches into workerd with Miniflare's own undici Request and Response.
type DispatchFetch = TestHarness["fetch"];

type WorkerConfig = Readonly<{
  configPath: string;
  vars: Readonly<Record<string, string>>;
  secrets: Readonly<Record<string, string>>;
}>;

export type WorkerFetch = (
  url: string,
  init?: RequestInit,
) => Promise<Response>;

// Wrangler loads `.dev.vars` and `.env` from beside the config it runs, so a
// developer's local settings would reach the Worker under test. The test runs
// the repository's config unchanged from an empty directory, with its entry
// resolved back into the repository.
function writeIsolatedConfig(
  options: Readonly<{ configPath: string; directory: string }>,
): string {
  const { rawConfig } = experimental_readRawConfig({
    config: resolve(REPO_ROOT, options.configPath),
  });
  const main = requireDefined(
    rawConfig.main,
    `${options.configPath} names no entry`,
  );
  const isolated = join(options.directory, "wrangler.json");
  writeFileSync(
    isolated,
    JSON.stringify({ ...rawConfig, main: resolve(REPO_ROOT, main) }),
  );
  return isolated;
}

// A Worker as `wrangler deploy` ships it, built from source and run on a local
// workerd with test settings in place of its deployed vars and secrets. Closing
// it removes its isolated config directory.
function createRuntime(config: WorkerConfig): TestHarness {
  const directory = mkdtempSync(join(tmpdir(), "typegraph-bdp-worker-"));
  const harness = createTestHarness({
    root: REPO_ROOT,
    workers: [
      {
        configPath: writeIsolatedConfig({
          configPath: config.configPath,
          directory,
        }),
        vars: { ...config.vars },
        secrets: { ...config.secrets },
      },
    ],
  });
  return {
    ...harness,
    close: async () => {
      try {
        await harness.close();
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    },
  };
}

// Settings are strings, as a deployment's vars are, so tests can supply invalid ones.
export type ScopeSettings = Readonly<{
  serviceUrl: string;
  authentication: string;
  token?: string;
}>;

// The standalone Worker: one scope, no control plane.
export function createScopeRuntime(settings: ScopeSettings): TestHarness {
  return createRuntime({
    configPath: "wrangler.jsonc",
    vars: {
      BDP_SERVICE_URL: settings.serviceUrl,
      BDP_AUTHENTICATION: settings.authentication,
    },
    secrets: settings.token === undefined ? {} : { BDP_TOKEN: settings.token },
  });
}

export type ControlPlaneSettings = Readonly<{
  serviceUrl: string;
  token: string;
}>;

export function createControlPlaneRuntime(
  settings: ControlPlaneSettings,
): TestHarness {
  return createRuntime({
    configPath: "wrangler.control-plane.jsonc",
    vars: { BDP_SERVICE_URL: settings.serviceUrl },
    secrets: { BDP_TOKEN: settings.token },
  });
}

// Sends Node's Fetch types through a Miniflare dispatcher and answers with
// Node's, so shared helpers read Worker replies like any other handler's.
export function nodeFetch(
  dispatch: DispatchFetch,
  bearer?: string,
): WorkerFetch {
  return async (url, init) => {
    const request = new Request(url, init);
    if (bearer !== undefined && !request.headers.has("authorization"))
      request.headers.set("authorization", `Bearer ${bearer}`);
    const body = request.body === null ? undefined : await request.bytes();
    const reply = await dispatch(request.url, {
      method: request.method,
      headers: Array.from(request.headers),
      ...(body === undefined ? {} : { body }),
    });
    return new Response(reply.body === null ? null : await reply.bytes(), {
      status: reply.status,
      statusText: reply.statusText,
      headers: Array.from(reply.headers),
    });
  };
}

const createdStoreSchema = z.discriminatedUnion("authentication", [
  z.strictObject({
    id: z.uuid(),
    endpoint: z.url(),
    authentication: z.literal("unauthenticated"),
  }),
  z.strictObject({
    id: z.uuid(),
    endpoint: z.url(),
    authentication: z.literal("bearer-token"),
    token: z.string().min(1),
  }),
]);
export type CreatedStore = z.output<typeof createdStoreSchema>;

// Creates a store through the control plane and answers with its ID, its
// endpoint, and, for a bearer-token store, its token.
export async function createStore(
  send: WorkerFetch,
  request: Readonly<{
    serviceUrl: string;
    authentication: CreatedStore["authentication"];
  }>,
): Promise<CreatedStore> {
  const reply = await send(new URL("stores", request.serviceUrl).href, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ authentication: request.authentication }),
  });
  const text = await reply.text();
  const created = parseJsonWith(text, createdStoreSchema);
  if (reply.status !== 201 || !created.ok)
    throw new TypeError(`Store creation answered ${reply.status}: ${text}`);
  return created.value;
}

// Sends as a store's client: with its token, when it has one.
export function storeClient(
  dispatch: DispatchFetch,
  store: CreatedStore,
): WorkerFetch {
  return nodeFetch(
    dispatch,
    store.authentication === "bearer-token" ? store.token : undefined,
  );
}

// Keeps a runtime listening for the enclosing suite.
export function listenDuringSuite(runtime: TestHarness): TestHarness {
  beforeAll(() => runtime.listen());
  afterAll(() => runtime.close());
  return runtime;
}

// Runs a test against a runtime of its own, closing it however the test ends.
export async function withRuntime(
  runtime: TestHarness,
  run: (runtime: TestHarness) => Promise<void>,
): Promise<void> {
  try {
    await runtime.listen();
    await run(runtime);
  } finally {
    await runtime.close();
  }
}

// A Core create Call for a note with an exact ID, as JSON.
export const createNote = (
  id: string,
  body: unknown,
  options: Readonly<{ idempotencyKey?: string }> = {},
): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/json", accept: "application/json" },
  body: JSON.stringify({
    arguments: {
      type: "example/note",
      body,
      requestedId: { kind: "exact", value: id },
    },
    ...options,
  }),
});

export const CREATE_PATH = "sys/packages/core/create/-/call";

// What every reply of either Worker carries, whoever made it: CORS access and
// `no-transform`, since Cloudflare's edge weakens the ETag of a reply it
// compresses.
export function expectReplyHeaders(reply: Response, label = ""): void {
  expect({
    label,
    cors: reply.headers.get("access-control-allow-origin"),
    noTransform: /\bno-transform\b/u.test(
      reply.headers.get("cache-control") ?? "",
    ),
  }).toStrictEqual({ label, cors: "*", noTransform: true });
}

const activeSchema = z.tuple([z.strictObject({ schema_doc: z.string() })]);

// Reaches a Durable Object's SQLite tables as an operator's tooling would.
// Damaging the active graph schema makes the object's database fail to open,
// as one written by an incompatible release would, from its next start.
export async function schemaDamage(
  runtime: TestHarness,
  object: Readonly<{ className: string; name: string }>,
): Promise<
  Readonly<{ damage: () => Promise<void>; repair: () => Promise<void> }>
> {
  const worker = runtime.getWorker();
  const sql = await worker.getDurableObjectStorage(object.className, {
    name: object.name,
  });
  const [{ schema_doc: intact }] = activeSchema.parse(
    await sql.exec(
      "SELECT schema_doc FROM typegraph_schema_versions WHERE is_active = '1'",
    ),
  );
  const setSchema = async (schema: string): Promise<void> => {
    await sql.exec(
      "UPDATE typegraph_schema_versions SET schema_doc = ? WHERE is_active = '1'",
      schema,
    );
  };
  return {
    damage: async () => {
      await setSchema("unreadable");
      await worker.evictDurableObject(object.className, { name: object.name });
    },
    repair: () => setSchema(intact),
  };
}
