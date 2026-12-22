import { defineEdge, defineGraph, defineNode } from "@nicia-ai/typegraph";
import { createLocalSqliteStore } from "@nicia-ai/typegraph/sqlite/local";
import type { TestHarness } from "wrangler";
import { z } from "zod";

import {
  createGraphScope,
  replayIndexes,
  replayNodes,
} from "../../src/adapters/graph-scope.ts";
import { openNiciaStore } from "../../src/adapters/nicia.ts";
import { openSqliteReplies } from "../../src/adapters/nicia/sqlite-replies.ts";
import { RECORD } from "../../src/adapters/nicia/types.ts";
import { reportToConsole } from "../../src/errors.ts";
import type { BdpStore } from "../../src/store.ts";
import {
  type Implementation,
  type Profile,
  readProfiles,
} from "./conformance-model.ts";
import { callPath, JSON_TYPE, serve } from "./http-fixture.ts";
import { fakeBrain } from "./nicia-brain.ts";
import { id as policyId, options } from "./nicia-fixture.ts";
import { storageEngines } from "./storage-engines.ts";
import {
  createControlPlaneRuntime,
  createStore,
  nodeFetch,
  storeClient,
} from "./worker-runtime.ts";

const BASE_URL = "https://conformance.example.test/scope/";
const SAMPLE = {
  id: "samples/first",
  type: "note",
  body: { title: "Sample", tags: ["a", "b"] },
} as const;

// A scope of this provider's own takes any type name under any ID.
const INFORMAL: Pick<ConformanceScope, "note" | "idOf"> = {
  note: { type: SAMPLE.type },
  idOf: (name) => name,
};

type Sample = Readonly<{ id: string; type: string }>;

// One scope of an implementation as a client reaches it, holding at least one
// readable resource: the sample.
export type ConformanceScope = Readonly<{
  base: string;
  profile: Profile;
  sample: Sample;
  // The type a case gives a record of its own, which admits any body, and the
  // ID the scope takes one under.
  note: Readonly<{ type: string; authority?: string }>;
  idOf: (name: string) => string;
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

function scopeOf(
  input: Readonly<{
    implementation: Implementation;
    store: BdpStore;
    sample: Sample;
  }> &
    Partial<Pick<ConformanceScope, "note" | "idOf">>,
): ConformanceScope {
  const { implementation, store, ...records } = input;
  const { send } = serve({
    store,
    baseUrl: BASE_URL,
    reportFault: reportToConsole,
  });
  return {
    ...INFORMAL,
    ...records,
    base: BASE_URL,
    profile: profiles[implementation],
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
  const { id } = scope.sample;
  const seededSample = await scope.send(callPath("create"), {
    method: "POST",
    headers: { "content-type": JSON_TYPE, accept: JSON_TYPE },
    body: JSON.stringify({
      arguments: {
        ...scope.note,
        body: SAMPLE.body,
        requestedId: { kind: "exact", value: id },
      },
    }),
  });
  if (!seededSample.ok)
    throw new TypeError(`Seeding failed with ${seededSample.status}`);
}

const typegraphHarnesses: ReadonlyArray<Harness> = storageEngines.map(
  (engine) => ({
    implementation: engine.implementation,
    open: async () => {
      const store = await engine.open();
      return closingOnFailure(store.close, async () => {
        const scope = scopeOf({
          implementation: engine.implementation,
          store,
          sample: SAMPLE,
        });
        await seedSample(scope);
        return { scope, close: store.close };
      });
    },
    shutdown: noShutdown,
  }),
);

const WORKER_TOKEN = "conformance-test-token-0123456789abcdef";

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
        ...INFORMAL,
        base: endpoint,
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

const nicia: Harness = {
  implementation: "nicia",
  open: async () => {
    const brain = fakeBrain();
    brain.put(policyId, {
      label: "Discount policy",
      fields: { body: "Maximum discount is 10%." },
    });
    const replies = await openSqliteReplies({
      path: ":memory:",
      brainId: options.brainId,
    });
    return closingOnFailure(replies.close, async () => ({
      scope: scopeOf({
        implementation: "nicia",
        store: await openNiciaStore({
          ...options,
          fetch: brain.fetch,
          replies,
        }),
        sample: { id: policyId, type: RECORD.type },
        note: RECORD,
        idOf: (name) => name.replaceAll("/", "-"),
      }),
      close: replies.close,
    }));
  },
  shutdown: noShutdown,
};

const Note = defineNode("note", { schema: z.looseObject({}) });
const cites = defineEdge("cites", { schema: z.object({}) });
const notes = defineGraph({
  id: "conformance",
  nodes: { note: { type: Note }, ...replayNodes },
  edges: { cites: { type: cites, from: [Note], to: [Note] } },
  indexes: [...replayIndexes],
});
const NOTES_AUTHORITY = "urn:example:conformance:notes:1";

const graphScope: Harness = {
  implementation: "graph",
  open: async () => {
    const store = await createLocalSqliteStore(notes, { fulltext: false });
    const close = () => store.close();
    return closingOnFailure(close, async () => {
      const idOf = (name: string): string => `${Note.kind}/${name}`;
      const scope = scopeOf({
        implementation: "graph",
        store: createGraphScope({
          store,
          package: {
            name: "notes",
            authority: NOTES_AUTHORITY,
            version: "1.0.0",
          },
          engine: "embedded",
          access: "write",
        }),
        sample: { id: idOf(SAMPLE.id), type: Note.kind },
        note: { type: Note.kind, authority: NOTES_AUTHORITY },
        idOf,
      });
      await seedSample(scope);
      return { scope, close };
    });
  },
  shutdown: noShutdown,
};

export const harnesses: ReadonlyArray<Harness> = [
  ...typegraphHarnesses,
  durableObjectHarness(),
  nicia,
  graphScope,
];
