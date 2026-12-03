import { createGraphScope } from "../../src/adapters/graph-scope.ts";
import { createNiciaRecordService } from "../../src/adapters/nicia.ts";
import {
  type BdpHandlerOptions,
  createBdpHandler,
} from "../../src/http/handler.ts";
import {
  type Implementation,
  type Profile,
  readProfiles,
} from "./conformance-model.ts";
import { openSqliteGraph, seeded } from "./graph-fixture.ts";
import { id as policyId, options, pointUrl, policy } from "./nicia-fixture.ts";
import { storageEngines } from "./storage-engines.ts";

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
}>;

const profiles = readProfiles();
// Read-only projections keep no revisions and do not account for retired ids.
const PROJECTION_MODEL = {
  revisionModel: "unversioned",
  idModel: "reusable",
} as const;

function scopeOf(
  input: Readonly<{
    implementation: Implementation;
    service: BdpHandlerOptions["service"];
    sample: Sample;
    model?: typeof PROJECTION_MODEL;
  }>,
): ConformanceScope {
  const { implementation, service, sample, model } = input;
  const handle = createBdpHandler({
    service,
    baseUrl: BASE_URL,
    openapi: OPENAPI,
    ...model,
  });
  return {
    base: BASE_URL,
    openapi: OPENAPI,
    profile: profiles[implementation],
    sample,
    send: (path, init) => handle(new Request(new URL(path, BASE_URL), init)),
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

const typegraphHarnesses: ReadonlyArray<Harness> = storageEngines.map(
  (engine) => ({
    implementation: engine.implementation,
    open: async () => {
      const service = await engine.open();
      return closingOnFailure(service.close, async () => {
        const scope = scopeOf({
          implementation: engine.implementation,
          service,
          sample: SAMPLE,
        });
        const { id, ...resource } = SAMPLE;
        const seededSample = await scope.send(id, {
          method: "PUT",
          body: JSON.stringify(resource),
        });
        if (!seededSample.ok)
          throw new TypeError(`Seeding failed with ${seededSample.status}`);
        return { scope, close: service.close };
      });
    },
  }),
);

// The Brain answers the policy record's point read and nothing else.
const brainFetch: typeof globalThis.fetch = (input) => {
  const url = input instanceof Request ? input.url : input.toString();
  return Promise.resolve(
    url === pointUrl ?
      Response.json({ data: policy("Maximum discount is 10%.", 1) })
    : Response.json({ message: "Record not found" }, { status: 404 }),
  );
};

const nicia: Harness = {
  implementation: "nicia",
  open: () =>
    Promise.resolve({
      scope: scopeOf({
        implementation: "nicia",
        service: createNiciaRecordService({ ...options, fetch: brainFetch }),
        model: PROJECTION_MODEL,
        sample: { id: policyId, type: "nicia/record" },
      }),
      close: () => Promise.resolve(),
    }),
};

const graphScope: Harness = {
  implementation: "graph",
  open: async () => {
    const store = await seeded(openSqliteGraph);
    return {
      scope: scopeOf({
        implementation: "graph",
        service: createGraphScope({
          store,
          semVer: GRAPH_SEMVER,
          engine: "embedded",
        }),
        model: PROJECTION_MODEL,
        sample: { id: "person/alice", type: "person" },
      }),
      close: () => store.close(),
    };
  },
};

export const harnesses: ReadonlyArray<Harness> = [
  ...typegraphHarnesses,
  nicia,
  graphScope,
];
