import { defineGraph, defineNode, embedding } from "@nicia-ai/typegraph";
import { createLocalPgliteStore } from "@nicia-ai/typegraph/postgres/pglite";
import { createLocalSqliteStore } from "@nicia-ai/typegraph/sqlite/local";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  createGraphScope,
  type GraphScopeOptions,
} from "../../src/adapters/graph-scope.ts";
import {
  nodeTypeDef,
  relationshipTypeDef,
} from "../../src/adapters/graph-scope/type-defs.ts";
import {
  LIMITS,
  type Resource,
  resourceIdSchema,
  resourceSchema,
} from "../../src/contracts.ts";
import { compareCodeUnits } from "../../src/domain/compare.ts";
import { AppError, ValidationError } from "../../src/errors.ts";
import { openBdpHandler } from "../../src/http/handler.ts";
import { localUrl } from "../../src/http/route.ts";
import { parseJson, parseJsonWith } from "../../src/parsing.ts";
import { requireDefined } from "../../src/result.ts";
import { readConformance } from "./conformance-model.ts";
import { pageSchema } from "./conformance-wire.ts";
import {
  graph,
  type GraphStore,
  openSqliteGraph,
  Person,
  person,
  seeded,
} from "./graph-fixture.ts";
import { propertyRuns } from "./property-budget.ts";
import { withStore } from "./storage-engines.ts";

const baseUrl = "https://graph.example.test/";

// More pages than any listing here can take; reaching it means a cursor stopped advancing.
const MAX_PAGES = 50;

const core = readConformance(
  "upstream/core.schema.json",
  z.looseObject({ $defs: z.record(z.string(), z.looseObject({})) }),
);
const coreSchema = (definition: string): z.ZodType =>
  z.fromJSONSchema({ ...core, $ref: `#/$defs/${definition}` });

const engines = [
  {
    name: "SQLite",
    open: openSqliteGraph,
  },
  {
    name: "PGlite",
    open: () =>
      createLocalPgliteStore(graph, { fulltext: false, vector: false }),
  },
] as const;

async function serve(
  store: GraphStore,
  options: Partial<Omit<GraphScopeOptions, "store">> = {},
) {
  const service = createGraphScope({
    store,
    semVer: "1.2.0",
    engine: "embedded",
    ...options,
  });
  const handle = await openBdpHandler({
    service,
    baseUrl,
    openapi: "{}",
    revisionModel: "unversioned",
    idModel: "reusable",
    reportFault: () => undefined,
  });
  const send = async (path: string) => {
    const response = await handle(new Request(new URL(path, baseUrl)));
    const parsed = parseJson(await response.text());
    return {
      status: response.status,
      body: parsed.ok ? parsed.value : undefined,
    };
  };
  return { service, send };
}

async function drain(
  send: Awaited<ReturnType<typeof serve>>["send"],
  query: string,
): Promise<ReadonlyArray<Resource>> {
  const items: Resource[] = [];
  const limit = Number(
    new URLSearchParams(query).get("limit") ?? LIMITS.pageDefault,
  );
  let cursor: string | undefined;
  do {
    const after =
      cursor === undefined ? "" : `&after=${encodeURIComponent(cursor)}`;
    const { status, body } = await send(`-/list?${query}${after}`);
    expect({ status, body }).toMatchObject({ status: 200 });
    const page = pageSchema.parse(body);
    expect(page.items.length).toBeLessThanOrEqual(limit);
    items.push(...page.items);
    cursor = page.cursor;
    expect(items.length).toBeLessThan(MAX_PAGES * 10);
  } while (cursor !== undefined);
  return items;
}

describe("the graph scope's type package", () => {
  it("lowers every exposed kind's Zod schema to a TypeDef the pinned core schema accepts", async () => {
    await withStore(seeded(engines[0].open), async (store) => {
      const { send } = await serve(store);
      const { status, body } = await send("types");
      expect(status).toBe(200);
      const resource = resourceSchema.parse(body);
      expect(coreSchema("PackageDef").safeParse(resource.body).success).toBe(
        true,
      );
      const elements = z
        .strictObject({
          semVer: z.literal("1.2.0"),
          elements: z.record(z.string(), resourceSchema),
        })
        .parse(resource.body).elements;
      expect(Object.keys(elements).toSorted()).toEqual([
        "knows",
        "member-of",
        "person",
        "team",
      ]);
      for (const element of Object.values(elements)) {
        expect(element.type).toBe("type-def");
        const valid = coreSchema("TypeDef").safeParse(element.body);
        expect(valid.error).toBeUndefined();
      }
      const typeDef = await send("types/person");
      expect(typeDef.body).toEqual(elements["person"]);
      expect(typeDef.body).toMatchObject({
        metadata: { description: "Someone on a team" },
        storageClass: "intrinsic",
      });
    });
  });

  it("keeps formats, bounds, optionality, nullability, enums and nested records", () => {
    const { properties } = nodeTypeDef({
      kind: "Person",
      shape: Person.schema.shape,
    });
    const byName = Object.fromEntries(
      properties.map(({ name, type }) => [name, type]),
    );
    expect(byName).toMatchObject({
      name: {
        kind: "nominal",
        name: "string",
        base: { kind: "scalar", of: "string" },
        refinement: { minLength: 1 },
      },
      email: {
        kind: "nominal",
        name: "email",
        base: { kind: "scalar", of: "string" },
      },
      age: {
        kind: "nominal",
        name: "optional",
        base: {
          kind: "nominal",
          name: "integer",
          base: { kind: "scalar", of: "number" },
          refinement: { minimum: 0 },
        },
      },
      status: {
        kind: "union",
        options: [
          { kind: "literal", value: "active" },
          { kind: "literal", value: "away" },
        ],
      },
      nickname: {
        kind: "union",
        options: [
          { kind: "scalar", of: "string" },
          { kind: "literal", value: null },
        ],
      },
      tags: {
        kind: "nominal",
        name: "array",
        base: { kind: "array", element: { kind: "scalar", of: "string" } },
        refinement: { maxItems: 5 },
      },
      profile: {
        kind: "record",
        open: false,
        fields: [
          {
            name: "bio",
            required: true,
            type: { kind: "scalar", of: "string" },
          },
          { name: "links", required: false, type: { kind: "array" } },
        ],
      },
    });
  });

  it("describes TypeGraph embeddings, open records and relationship endpoints", () => {
    const { properties } = nodeTypeDef({
      kind: "Doc",
      shape: z.object({
        vector: embedding(3),
        extra: z.looseObject({}),
        counts: z.record(z.string(), z.int()),
      }).shape,
    });
    expect(properties).toEqual([
      {
        name: "vector",
        type: {
          kind: "nominal",
          name: "embedding",
          base: { kind: "array", element: { kind: "scalar", of: "number" } },
          refinement: { minItems: 3, maxItems: 3 },
        },
      },
      { name: "extra", type: { kind: "record", fields: [], open: true } },
      {
        name: "counts",
        type: {
          kind: "json-schema",
          text: JSON.stringify(
            z.toJSONSchema(z.record(z.string(), z.int()), { io: "output" }),
          ).replace(
            '"$schema":"https://json-schema.org/draft/2020-12/schema",',
            "",
          ),
        },
      },
    ]);
    const relationship = relationshipTypeDef({
      kind: "memberOf",
      shape: z.object({ since: z.int() }).shape,
      sources: ["person"],
      targets: ["team", "person", "team"],
    });
    expect(relationship.properties.slice(0, 2)).toEqual([
      { name: "source", type: { kind: "type-ref", to: { path: "person" } } },
      {
        name: "target",
        type: {
          kind: "union",
          options: [
            { kind: "type-ref", to: { path: "team" } },
            { kind: "type-ref", to: { path: "person" } },
          ],
        },
      },
    ]);
  });

  it("refuses kinds it cannot describe or address before serving anything", async () => {
    const store = await seeded(engines[0].open);
    try {
      const refused = (
        options: Partial<Omit<GraphScopeOptions, "store">>,
      ): unknown => {
        try {
          createGraphScope({
            store,
            semVer: "1.0.0",
            engine: "embedded",
            ...options,
          });
          return undefined;
        } catch (error) {
          return error instanceof ValidationError ? error.message : error;
        }
      };
      expect(refused({ semVer: "v1" })).toBe("v1 is not a semantic version");
      expect(refused({ kinds: ["Robot"] })).toBe(
        "The graph has no node or edge kind Robot",
      );
      expect(refused({ kinds: ["Person", "memberOf"] })).toBe(
        "Edge kind memberOf connects no exposed node kinds",
      );
      expect(() =>
        nodeTypeDef({ kind: "Clock", shape: z.object({ at: z.date() }).shape }),
      ).toThrow("Clock.at has no JSON representation");
      expect(() =>
        nodeTypeDef({
          kind: "Size",
          shape: z.object({ n: z.string().transform((value) => value.length) })
            .shape,
        }),
      ).toThrow("Size.n has no JSON representation");
      expect(() =>
        relationshipTypeDef({
          kind: "link",
          shape: z.object({ source: z.string() }).shape,
          sources: ["a"],
          targets: ["b"],
        }),
      ).toThrow(
        "Edge kind link has a source property, which a BDP relationship reserves",
      );
    } finally {
      await store.close();
    }
  });

  it("refuses kinds whose type paths collide or claim a reserved path", async () => {
    const plain = z.object({ title: z.string() });
    const claim = async (kinds: ReadonlyArray<string>) => {
      const nodes = Object.fromEntries(
        kinds.map((kind) => [
          kind,
          { type: defineNode(kind, { schema: plain }) },
        ]),
      );
      const store = await createLocalSqliteStore(
        defineGraph({ id: "collision", nodes, edges: {} }),
        { fulltext: false },
      );
      try {
        createGraphScope({ store, semVer: "1.0.0", engine: "embedded" });
        return "served";
      } catch (error) {
        return error instanceof ValidationError ? error.message : error;
      } finally {
        await store.close();
      }
    };
    expect(await claim(["TeamMember", "team_member"])).toBe(
      "Kinds TeamMember and team_member share the type path team-member",
    );
    expect(await claim(["Types"])).toBe(
      "Kind Types would claim the reserved path types",
    );
    expect(await claim(["Sys"])).toBe(
      "Kind Sys would claim the reserved path sys",
    );
    expect(await claim(["HTTPServer"])).toBe("served");
  });
});

describe.each(engines)("the graph scope on $name", (engine) => {
  it("serves nodes as typed resources and edges as relationships under the package authority", async () => {
    await withStore(seeded(engine.open), async (store) => {
      const { send } = await serve(store);
      const bob = await send("person/bob");
      expect(bob.status).toBe(200);
      expect(bob.body).toMatchObject({
        id: { id: "person/bob" },
        type: "person",
        authority: { id: "types" },
        body: { ...person("bob"), age: 41, nickname: "B" },
      });
      expect(resourceSchema.parse(bob.body).createdAt).toBeDefined();
      const membership = await send("member-of/m1");
      expect(membership.body).toMatchObject({
        id: { id: "member-of/m1" },
        type: "member-of",
        authority: { id: "types" },
        body: {
          source: { id: "person/alice" },
          target: { id: "team/graph" },
          role: "lead",
          since: 2024,
        },
      });
      const relationship = resourceSchema.parse(membership.body);
      expect(coreSchema("rel").safeParse(relationship.body).success).toBe(true);
      const target = await send("team/graph");
      expect(target.body).toMatchObject({ body: { title: "Graph" } });
      const missing = [
        "person/carol",
        "team/alice",
        "robot/x",
        "person",
        "types/robot",
      ];
      const statuses = await Promise.all(
        missing.map(async (id) => [id, (await send(id)).status] as const),
      );
      expect(Object.fromEntries(statuses)).toEqual(
        Object.fromEntries(missing.map((id) => [id, 404])),
      );
      expect((await send("person/bob?revision=r1")).status).toBe(400);
    });
  });

  it("pages every exposed resource once and narrows by type and body filters", async () => {
    await withStore(seeded(engine.open), async (store) => {
      const { send } = await serve(store);
      const everything = await drain(send, "limit=2");
      expect(everything.map((resource) => resource.id.id)).toEqual([
        "knows/k1",
        "member-of/m1",
        "person/alice",
        "person/bob",
        "team/graph",
        "types",
        "types/knows",
        "types/member-of",
        "types/person",
        "types/team",
      ]);
      const people = await drain(
        send,
        `where=${encodeURIComponent(JSON.stringify([{ kind: "is-type", type: "person" }]))}&limit=1`,
      );
      expect(people.map((resource) => resource.id.id)).toEqual([
        "person/alice",
        "person/bob",
      ]);
      const leads = await drain(
        send,
        `where=${encodeURIComponent(JSON.stringify([{ kind: "compare", field: ["body", "role"], op: "eq", value: "lead" }]))}`,
      );
      expect(leads.map((resource) => resource.id.id)).toEqual(["member-of/m1"]);
      const limited = await serve(store, { kinds: ["Team"] });
      expect(
        (await drain(limited.send, "limit=1")).map(
          (resource) => resource.id.id,
        ),
      ).toEqual(["team/graph", "types", "types/team"]);
      expect((await limited.send("person/alice")).status).toBe(404);
    });
  });

  it("binds a cursor to its filter and refuses one it did not issue", async () => {
    await withStore(seeded(engine.open), async (store) => {
      const { send } = await serve(store);
      const first = pageSchema.parse((await send("-/list?limit=1")).body);
      const typed = encodeURIComponent(
        JSON.stringify([{ kind: "is-type", type: "team" }]),
      );
      expect(
        (
          await send(
            `-/list?limit=1&where=${typed}&after=${first.cursor ?? ""}`,
          )
        ).status,
      ).toBe(400);
      expect((await send("-/list?after=not-a-cursor!")).status).toBe(400);
      const issued = parseJsonWith(
        Buffer.from(first.cursor ?? "", "base64url").toString(),
        z.looseObject({ selection: z.string() }),
      );
      expect(issued.ok).toBe(true);
      const foreign = Buffer.from(
        JSON.stringify({
          selection: issued.ok ? issued.value.selection : "",
          section: "robot",
          after: "",
        }),
      ).toString("base64url");
      expect((await send(`-/list?after=${foreign}`)).status).toBe(400);
    });
  });
});

// Fragments that compose TypeGraph ids BDP cannot address: dot segments, empty
// segments, backslashes and control characters, beside ones it can.
const idFragment = fc.oneof(
  fc.constantFrom(".", "..", "/", "\\", "\t", "-", "%2F", "~"),
  fc.string({ unit: "grapheme", minLength: 1, maxLength: 3 }),
);
const graphId = fc
  .array(idFragment, { minLength: 1, maxLength: 3 })
  .map((fragments) => fragments.join(""));
const isResourceId = (id: string): boolean =>
  resourceIdSchema.safeParse(id).success;

describe("the graph scope's addressing", () => {
  it("lists, each once, exactly the records GET serves at their ids, for any ids and page size", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(graphId, { maxLength: 12 }),
        fc.uniqueArray(
          fc.record({ id: graphId, from: fc.nat(), to: fc.nat() }),
          { maxLength: 12, selector: (edge) => edge.id },
        ),
        fc.integer({ min: 1, max: 7 }),
        async (people, acquaintances, limit) => {
          await withStore(openSqliteGraph(), async (store) => {
            for (const id of people)
              await store.nodes.Person.create(person("p"), { id });
            const edges =
              people.length === 0 ?
                []
              : acquaintances.map(({ id, from, to }) => ({
                  id,
                  from: requireDefined(
                    people[from % people.length],
                    "no source",
                  ),
                  to: requireDefined(people[to % people.length], "no target"),
                }));
            for (const { id, from, to } of edges)
              await store.edges.knows.create(
                { kind: "Person", id: from },
                { kind: "Person", id: to },
                {},
                { id },
              );
            const { send } = await serve(store, {
              kinds: ["Person", "knows"],
            });
            const listed = await drain(send, `limit=${String(limit)}`);
            const ids = listed.map((resource) => resource.id.id);
            expect(new Set(ids).size).toBe(ids.length);
            for (const resource of listed) {
              const served = await send(
                localUrl(new URL(baseUrl), resource.id.id),
              );
              expect(served).toEqual({ status: 200, body: resource });
            }
            const expected = [
              ...people
                .map((id) => `person/${id}`)
                .filter((id) => isResourceId(id)),
              ...edges
                .filter(
                  ({ id, from, to }) =>
                    isResourceId(`knows/${id}`) &&
                    isResourceId(`person/${from}`) &&
                    isResourceId(`person/${to}`),
                )
                .map(({ id }) => `knows/${id}`),
            ];
            expect(
              ids
                .filter((id) => id !== "types" && !id.startsWith("types/"))
                .toSorted(compareCodeUnits),
            ).toEqual(expected.toSorted(compareCodeUnits));
            const records = [
              ...people.map((id) => `person/${id}`),
              ...edges.map(({ id }) => `knows/${id}`),
            ];
            for (const id of records) {
              const served = await send(localUrl(new URL(baseUrl), id));
              const servesRecord =
                served.status === 200 &&
                resourceSchema.safeParse(served.body).data?.id.id === id;
              expect({ id, servesRecord }).toEqual({
                id,
                servesRecord: ids.includes(id),
              });
            }
          });
        },
      ),
      { numRuns: propertyRuns({ ci: 40, local: 60 }) },
    );
  });

  it("reports a closed store as a fault of the declared engine", async () => {
    for (const [engine, status] of [
      ["embedded", 500],
      ["server", 502],
    ] as const) {
      const store = await openSqliteGraph();
      const service = createGraphScope({ store, semVer: "1.0.0", engine });
      await store.close();
      const failure = await service
        .get({ id: resourceIdSchema.parse("person/alice") })
        .catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(AppError);
      expect(failure).toMatchObject({
        kind: status === 500 ? "internal" : "upstream",
      });
    }
  });
});
