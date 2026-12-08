import { readFileSync } from "node:fs";

import type { TestHarness } from "wrangler";

import { createGraphScope } from "../../src/adapters/graph-scope.ts";
import { openNiciaRecordService } from "../../src/adapters/nicia.ts";
import { reportToConsole } from "../../src/errors.ts";
import type { ScopeModel } from "../../src/http/handler.ts";
import type { UnversionedStore } from "../../src/store.ts";
import {
  type Implementation,
  type Profile,
  readProfiles,
} from "./conformance-model.ts";
import { openSqliteGraph, seeded } from "./graph-fixture.ts";
import { serve } from "./http-fixture.ts";
import {
  brainUrl,
  id as policyId,
  identityReply,
  options,
  pointUrl,
  policy,
} from "./nicia-fixture.ts";
import { storageEngines } from "./storage-engines.ts";
import {
  createControlPlaneRuntime,
  createStore,
  nodeFetch,
  storeClient,
} from "./worker-runtime.ts";

const BASE_URL = "https://conformance.example.test/scope/";
const OPENAPI =
  '{"openapi":"3.1.1","info":{"title":"BDP Core","version":"0.2.3"},"paths":{}}';
const GRAPH_SEMVER = "1.0.0";
const SAMPLE = {
  id: "samples/first",
  type: "note",
  body: { title: "Sample", tags: ["a", "b"] },
} as const;

type Sample = Readonly<{ id: string; type: string }>;

// One scope of an implementation as a client reaches it, holding at least one
// readable resource: the sample.
export type ConformanceScope = Readonly<{
  base: string;
  openapi: string;
  profile: Profile;
  sample: Sample;
  send: (path: string, init?: RequestInit) => Promise<Response>;
}>;
type OpenScope = Readonly<{
  scope: ConformanceScope;
  close: () => Promise<void>;
}>;
export type Harness = Readonly<{
  implementation: Implementation;
  open: () => Promise<OpenScope>;
  // Stops what the harness keeps running across the scopes it opens.
  shutdown: () => Promise<void>;
}>;

const profiles = readProfiles();
// Read-only projections keep no revisions and do not account for retired ids.
const projection = (service: UnversionedStore): ScopeModel => ({
  service,
  revisionModel: "unversioned",
  idModel: "reusable",
});

async function scopeOf(
  input: Readonly<{
    implementation: Implementation;
    model: ScopeModel;
    sample: Sample;
  }>,
): Promise<ConformanceScope> {
  const { implementation, model, sample } = input;
  const { send } = await serve({
    ...model,
    baseUrl: BASE_URL,
    openapi: OPENAPI,
    reportFault: reportToConsole,
  });
  return {
    base: BASE_URL,
    openapi: OPENAPI,
    profile: profiles[implementation],
    sample,
    send,
  };
}

async function closingOnFailure<T>(
  close: () => Promise<void>,
  open: () => Promise<T>,
): Promise<T> {
  try {
    return await open();
  } catch (cause) {
    await close();
    throw cause;
  }
}

const noShutdown = (): Promise<void> => Promise.resolve();

async function seedSample(scope: ConformanceScope): Promise<void> {
  const { id, ...resource } = SAMPLE;
  const seededSample = await scope.send(id, {
    method: "PUT",
    body: JSON.stringify(resource),
  });
  if (!seededSample.ok)
    throw new TypeError(`Seeding failed with ${seededSample.status}`);
}

const typegraphHarnesses: ReadonlyArray<Harness> = storageEngines.map(
  (engine) => ({
    implementation: engine.implementation,
    open: async () => {
      const service = await engine.open();
      return closingOnFailure(service.close, async () => {
        const scope = await scopeOf({
          implementation: engine.implementation,
          model: { service },
          sample: SAMPLE,
        });
        await seedSample(scope);
        return { scope, close: service.close };
      });
    },
    shutdown: noShutdown,
  }),
);

const WORKER_TOKEN = "conformance-test-token-0123456789abcdef";
// The Worker serves the vendored document's bytes.
const WORKER_OPENAPI = readFileSync(
  new URL("../../conformance/upstream/core.openapi.json", import.meta.url),
  "utf8",
);

// Every scope is a store created through the control plane of one local Worker
// runtime, and every request takes the deployed route through the Worker.
function durableObjectHarness(): Harness {
  let runtime: TestHarness | undefined;
  return {
    implementation: "durable-object",
    open: async () => {
      runtime ??= createControlPlaneRuntime({
        serviceUrl: BASE_URL,
        token: WORKER_TOKEN,
      });
      await runtime.listen();
      const store = await createStore(nodeFetch(runtime.fetch, WORKER_TOKEN), {
        serviceUrl: BASE_URL,
        authentication: "bearer-token",
      });
      const { endpoint } = store;
      const send = storeClient(runtime.fetch, store);
      const scope: ConformanceScope = {
        base: endpoint,
        openapi: WORKER_OPENAPI,
        profile: profiles["durable-object"],
        sample: SAMPLE,
        send: (path, init) => send(new URL(path, endpoint).href, init),
      };
      await seedSample(scope);
      return { scope, close: () => Promise.resolve() };
    },
    shutdown: async () => {
      await runtime?.close();
      runtime = undefined;
    },
  };
}

// The Brain answers its identity, the policy record's point read, and nothing else.
const brainFetch: typeof globalThis.fetch = (input) => {
  const url = input instanceof Request ? input.url : input.toString();
  return Promise.resolve(
    url === brainUrl ? identityReply()
    : url === pointUrl ?
      Response.json({ data: policy("Maximum discount is 10%.", 1) })
    : Response.json({ message: "Record not found" }, { status: 404 }),
  );
};

const nicia: Harness = {
  implementation: "nicia",
  open: async () => ({
    scope: await scopeOf({
      implementation: "nicia",
      model: projection(
        await openNiciaRecordService({ ...options, fetch: brainFetch }),
      ),
      sample: { id: policyId, type: "nicia/record" },
    }),
    close: () => Promise.resolve(),
  }),
  shutdown: noShutdown,
};

const graphScope: Harness = {
  implementation: "graph",
  open: async () => {
    const store = await seeded(openSqliteGraph);
    return {
      scope: await scopeOf({
        implementation: "graph",
        model: projection(
          createGraphScope({
            store,
            baseUrl: BASE_URL,
            semVer: GRAPH_SEMVER,
            engine: "embedded",
          }),
        ),
        sample: { id: "person/alice", type: "person" },
      }),
      close: () => store.close(),
    };
  },
  shutdown: noShutdown,
};

export const harnesses: ReadonlyArray<Harness> = [
  ...typegraphHarnesses,
  durableObjectHarness(),
  nicia,
  graphScope,
];
