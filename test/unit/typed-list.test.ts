import { createLocalSqliteStore } from "@nicia-ai/typegraph/sqlite/local";
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  createTypeGraphStore,
  singleWriterTransactions,
  type TypeGraphStore,
} from "../../src/adapters/typegraph.ts";
import {
  type Filter,
  type Resource,
  type ResourceId,
  resourceIdSchema,
} from "../../src/contracts.ts";
import { compareCodeUnits } from "../../src/domain/compare.ts";
import { graph } from "../../src/graph.ts";
import { openBdpHandler } from "../../src/http/handler.ts";
import type { BdpStore } from "../../src/store.ts";
import { bodyOf, pageSchema } from "./conformance-wire.ts";
import { scaledRuns } from "./property-budget.ts";
import {
  fullPage,
  limitOf,
  storageEngines,
  success,
  withStore,
} from "./storage-engines.ts";

// Types that share leading characters without sharing a path segment, and a
// non-ASCII one whose key orders above every ASCII one.
const TYPES = ["a", "a/b", "a/b/c", "ab", "a0", "a.b", "b", "€", "€/a"];
const IDS = ["p", "q", "r/s", "t", "€"].map((id) => resourceIdSchema.parse(id));

type Write =
  | Readonly<{ kind: "put"; id: ResourceId; type: string }>
  | Readonly<{ kind: "delete"; id: ResourceId }>;
type Condition = Extract<Filter[number], { kind: "is-type" }>;

const write: fc.Arbitrary<Write> = fc.oneof(
  fc.record({
    kind: fc.constant("put" as const),
    id: fc.constantFrom(...IDS),
    type: fc.constantFrom(...TYPES),
  }),
  fc.record({
    kind: fc.constant("delete" as const),
    id: fc.constantFrom(...IDS),
  }),
);
const condition: fc.Arbitrary<Condition> = fc.record({
  kind: fc.constant("is-type" as const),
  type: fc
    .constantFrom(...TYPES)
    .map((type) => ({ type: resourceIdSchema.parse(type) })),
  match: fc.constantFrom("exact" as const, "is-a" as const),
});

// The spec's is-type over unqualified paths: the exact path, or for is-a the
// path and every path that refines it beneath a segment boundary.
const holds = (type: string, { type: wanted, match }: Condition): boolean =>
  type === wanted.type ||
  (match === "is-a" && type.startsWith(`${wanted.type}/`));

// The live type of each identity after the writes, as a permanent-id scope
// keeps it: a retired identity is never written again.
function model(writes: ReadonlyArray<Write>): ReadonlyMap<string, string> {
  const types = new Map<string, string>();
  const retired = new Set<string>();
  for (const step of writes) {
    if (retired.has(step.id)) continue;
    if (step.kind === "put") types.set(step.id, step.type);
    else if (types.delete(step.id)) retired.add(step.id);
  }
  return types;
}

async function apply(store: TypeGraphStore, step: Write): Promise<void> {
  // A refused write, such as one to a retired id, leaves the scope unchanged.
  if (step.kind === "put")
    await store.put({
      id: step.id,
      resource: { type: step.type, body: {} },
      guards: {},
      context: {},
    });
  else await store.delete({ id: step.id, guards: {}, context: {} });
}

describe.each(storageEngines)("is-type lists on $name", (engine) => {
  it("pages exactly the identities whose type matched at the first page, across later writes", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(write, { maxLength: 14 }),
        fc.array(write, { maxLength: 8 }),
        fc.array(condition, { minLength: 1, maxLength: 2 }),
        fc.integer({ min: 1, max: 3 }),
        async (before, during, where, limit) => {
          await withStore(engine.open(), async (store) => {
            for (const step of before) await apply(store, step);
            const expected = [...model(before)]
              .filter(([, type]) => where.every((on) => holds(type, on)))
              .map(([id]) => id)
              .toSorted(compareCodeUnits);
            const seen: Resource[] = [];
            const pageLimit = limitOf(limit);
            let page = success(
              await store.enumerate({ where, limit: pageLimit }),
            );
            seen.push(...page.items);
            // Writes after the first page do not reach the rest.
            for (const step of during) await apply(store, step);
            while (page.cursor !== undefined) {
              page = success(
                await store.enumerate({
                  where,
                  limit: pageLimit,
                  after: page.cursor,
                }),
              );
              seen.push(...page.items);
            }
            expect(seen.map((item) => item.id.id)).toStrictEqual(expected);
          });
        },
      ),
      { numRuns: scaledRuns({ ci: 20, local: 40 }, engine.traceRunScale) },
    );
  });

  it("matches an intrinsic by type only while it is active", async () => {
    const baseUrl = "https://example.test/scope/";
    const listed = async (
      service: Pick<BdpStore, "get"> & Partial<BdpStore>,
      type: string,
    ) => {
      const handle = await openBdpHandler({
        service,
        baseUrl,
        openapi: "{}",
      });
      const where = encodeURIComponent(
        JSON.stringify([{ kind: "is-type", type: { type } }]),
      );
      const response = await handle(
        new Request(`${baseUrl}-/enumerate?where=${where}`),
      );
      const page = await bodyOf(response, pageSchema);
      return page.items.map((item) => item.id.id);
    };
    await withStore(engine.open(), async (store) => {
      expect(await listed(store, "channel")).toStrictEqual(["sys/changes"]);
      expect(await listed(store, "capabilities")).toStrictEqual([
        "sys/capabilities",
      ]);
      // Served without a changefeed, the channel descriptor is withdrawn.
      const { pull: _withdrawn, ...withoutFeed } = store;
      expect(await listed(withoutFeed, "channel")).toStrictEqual([]);
      // Restored, it is listed once, not once per activation.
      expect(await listed(store, "channel")).toStrictEqual(["sys/changes"]);
    });
  });
});

describe("is-type list cost", () => {
  it("reads only identities that have held a matching type", async () => {
    const sqlite = await createLocalSqliteStore(graph, { fulltext: false });
    const transaction = singleWriterTransactions(sqlite);
    let queries = 0;
    const store = await createTypeGraphStore({
      backend: {
        store: sqlite,
        call: (_what, run) => run(),
        transaction: (run, mode) =>
          transaction(
            (tx) =>
              run({
                nodes: tx.nodes,
                query: () => {
                  queries++;
                  return tx.query();
                },
              }),
            mode,
          ),
      },
    });
    try {
      const put = (id: string, type: string) =>
        store.put({
          id: resourceIdSchema.parse(id),
          resource: { type, body: {} },
          guards: {},
          context: {},
        });
      for (let index = 0; index < 150; index++)
        success(await put(`other/${String(index).padStart(3, "0")}`, "other"));
      for (const id of ["match/1", "match/2"]) success(await put(id, "wanted"));
      success(await put("changed", "wanted"));
      success(await put("changed", "other"));
      const read = async (type: ResourceId) => {
        queries = 0;
        const page = success(
          await store.enumerate({
            ...fullPage,
            where: [{ kind: "is-type", type: { type } }],
          }),
        );
        return { ids: page.items.map((item) => item.id.id), queries };
      };
      // One candidate query, and one state read per identity that has held
      // the type, however many identities never held it.
      expect(await read(resourceIdSchema.parse("absent"))).toStrictEqual({
        ids: [],
        queries: 1,
      });
      expect(await read(resourceIdSchema.parse("wanted"))).toStrictEqual({
        ids: ["match/1", "match/2"],
        queries: 4,
      });
    } finally {
      await store.close();
    }
  });
});
