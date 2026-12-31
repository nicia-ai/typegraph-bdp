import {
  defineEdge,
  defineGraph,
  defineNode,
  embedding,
} from "@nicia-ai/typegraph";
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
  isLive,
  jsonValueSchema,
  type LiveResource,
  type ResourceId,
  resourceIdSchema,
  resourceSchema,
} from "../../src/contracts.ts";
import type { BeadSchema } from "../../src/contracts/model.ts";
import { compareCodePoints } from "../../src/domain/compare.ts";
import { typeKey } from "../../src/domain/packages/schemas.ts";
import { valueProblem } from "../../src/domain/packages/value.ts";
import { localUrl } from "../../src/domain/resource-url.ts";
import { AppError } from "../../src/errors.ts";
import { requireDefined } from "../../src/result.ts";
import {
  graph,
  type GraphStore,
  openSqliteGraph,
  person,
  seeded,
} from "./graph-fixture.ts";
import {
  accepting,
  bodyOf,
  expectProblem,
  JSON_TYPE,
  SCOPE_URL,
  serve,
} from "./http-fixture.ts";
import { propertyRuns } from "./property-budget.ts";
import { success, withStore } from "./storage-engines.ts";

const identity = {
  name: "people",
  authority: "urn:example:people:1",
  version: "1.0.0",
} as const;
const scopeOf = (
  store: GraphScopeOptions["store"],
  options: Partial<Omit<GraphScopeOptions, "store">> = {},
) =>
  createGraphScope({
    store,
    package: identity,
    engine: "embedded",
    access: "read",
    ...options,
  });

const engines = [
  { name: "SQLite", open: openSqliteGraph },
  {
    name: "PGlite",
    open: () =>
      createLocalPgliteStore(graph, { fulltext: false, vector: false }),
  },
] as const;

// Every resource the scope lists, or the first `limit`.
const listed = async (
  scope: ReturnType<typeof scopeOf>,
  limit?: number,
): Promise<ReadonlyArray<LiveResource>> =>
  success(
    await scope.list({
      includeSystem: true,
      ...(limit === undefined ? {} : { limit }),
    }),
  ).items;

// Every resource that passes a test, read `limit` at a time, each window past
// the last ID of the one before.
const walked = async (
  scope: ReturnType<typeof scopeOf>,
  limit: number,
  matching?: (resource: LiveResource) => boolean,
): Promise<ReadonlyArray<string>> => {
  const ids: string[] = [];
  let after: ResourceId | undefined;
  for (;;) {
    const { items } = success(
      await scope.list({
        includeSystem: true,
        limit,
        ...(after === undefined ? {} : { after }),
        ...(matching === undefined ? {} : { matching }),
      }),
    );
    ids.push(...items.map(({ id }) => id.id));
    if (items.length < limit) return ids;
    after = resourceIdSchema.parse(ids.at(-1));
  }
};

const schemaOf = (
  scope: ReturnType<typeof scopeOf>,
  kind: string,
): BeadSchema =>
  requireDefined(
    scope.catalog.types.get(
      typeKey({ authority: identity.authority, type: kind }),
    ),
    `${kind} is not installed`,
  ).schema;

describe("the graph scope's package", () => {
  it("installs a bead type per exposed kind, and every served record satisfies its own", async () => {
    await withStore(seeded(openSqliteGraph), async (store) => {
      const scope = scopeOf(store);
      expect(
        scope.descriptors
          .map(({ id }) => id.id)
          .filter((id) => id.startsWith("sys/packages/people"))
          .toSorted(compareCodePoints),
      ).toStrictEqual([
        "sys/packages/people",
        "sys/packages/people/Person",
        "sys/packages/people/Team",
        "sys/packages/people/knows",
        "sys/packages/people/knows_source",
        "sys/packages/people/knows_target",
        "sys/packages/people/memberOf",
        "sys/packages/people/memberOf_source",
        "sys/packages/people/memberOf_target",
      ]);
      const resources = (await listed(scope)).filter(
        ({ authority }) => authority === identity.authority,
      );
      expect(resources.map(({ id }) => id.id)).toStrictEqual([
        "Person/alice",
        "Person/bob",
        "Team/graph",
        "knows/k1",
        "memberOf/m1",
      ]);
      for (const resource of resources)
        expect({
          id: resource.id.id,
          problem: valueProblem({
            schema: schemaOf(scope, resource.type),
            value: resource.body,
            schemas: scope.catalog.schemas,
          }),
        }).toStrictEqual({ id: resource.id.id, problem: undefined });
    });
  });

  it("keeps formats, bounds, optionality, enums and nested records, and refuses a value outside them", async () => {
    await withStore(openSqliteGraph(), (store) => {
      const scope = scopeOf(store);
      const schema = schemaOf(scope, "Person");
      const problemOf = (value: object) =>
        valueProblem({
          schema,
          value: jsonValueSchema.parse({ ...person("x"), ...value }),
          schemas: scope.catalog.schemas,
        });
      expect(problemOf({})).toBeUndefined();
      expect(problemOf({ name: "" })).toMatch(/at least 1/u);
      expect(problemOf({ age: -1 })).toMatch(/at least 0/u);
      expect(problemOf({ age: 1.5 })).toMatch(/integer/u);
      expect(problemOf({ status: "gone" })).toMatch(/alternatives/u);
      expect(problemOf({ nickname: 3 })).toMatch(/alternatives/u);
      expect(problemOf({ tags: ["a", "b", "c", "d", "e", "f"] })).toMatch(
        /at most 5 items/u,
      );
      expect(problemOf({ profile: { bio: "b", extra: 1 } })).toMatch(
        /not declared/u,
      );
      const { email: _email, ...unreachable } = person("x");
      expect(
        valueProblem({
          schema,
          value: jsonValueSchema.parse(unreachable),
          schemas: scope.catalog.schemas,
        }),
      ).toMatch(/email/u);
    });
  });

  it("describes embeddings, open records and the endpoints of an edge", async () => {
    const Doc = defineNode("Doc", {
      schema: z.object({
        vector: embedding(3),
        extra: z.looseObject({}),
        counts: z.record(z.string(), z.int()),
      }),
    });
    const Tag = defineNode("Tag", { schema: z.object({}) });
    const tagged = defineEdge("tagged", {
      schema: z.object({ w: z.number() }),
    });
    const store = await createLocalSqliteStore(
      defineGraph({
        id: "docs",
        nodes: { Doc: { type: Doc }, Tag: { type: Tag } },
        edges: { tagged: { type: tagged, from: [Doc, Tag], to: [Tag] } },
      }),
      { fulltext: false },
    );
    try {
      const scope = scopeOf(store);
      const doc = schemaOf(scope, "Doc");
      const fits = (value: object) =>
        valueProblem({
          schema: doc,
          value: jsonValueSchema.parse(value),
          schemas: scope.catalog.schemas,
        });
      expect(
        fits({ vector: [1, 2, 3], extra: { a: 1 }, counts: { a: 1 } }),
      ).toBeUndefined();
      expect(fits({ vector: [1, 2], extra: {}, counts: {} })).toMatch(
        /at least 3/u,
      );
      expect(
        fits({ vector: [1, 2, 3], extra: {}, counts: { a: 0.5 } }),
      ).toMatch(/counts\/a/u);
      const edge = schemaOf(scope, "tagged");
      const managed = (type: string) => ({
        kind: "link",
        relationship: { authority: identity.authority, memberName: type },
        compact: true,
      });
      expect(
        edge.kind === "record" ?
          edge.properties.map(({ name, type, required }) => ({
            name,
            type,
            required,
          }))
        : edge,
      ).toStrictEqual([
        {
          name: "source",
          type: managed("tagged_source"),
          required: true,
        },
        { name: "target", type: managed("tagged_target"), required: true },
        { name: "w", type: { kind: "scalar", of: "number" }, required: true },
      ]);
    } finally {
      await store.close();
    }
  });

  it("publishes every constraint a kind's schema states", async () => {
    const Tree = z.object({
      name: z.string(),
      get children() {
        return z.array(Tree);
      },
    });
    const Shape = defineNode("Shape", {
      schema: z
        .object({
          at: z.tuple([z.int(), z.string()]),
          only: z.tuple([z.string()]),
          none: z.tuple([]),
          absent: z.never().optional(),
          sized: z.partialRecord(z.enum(["s", "m"]), z.int()),
          mail: z.email(),
          framed: z.string().startsWith("<").endsWith(">").regex(/b/u),
          tree: Tree,
        })
        .catchall(z.number()),
    });
    const Loop = defineNode("Loop", { schema: Tree });
    const store = await createLocalSqliteStore(
      defineGraph({
        id: "shapes",
        nodes: { Shape: { type: Shape }, Loop: { type: Loop } },
        edges: {},
      }),
      { fulltext: false },
    );
    try {
      const scope = scopeOf(store);
      const fits = (kind: string, value: object) =>
        valueProblem({
          schema: schemaOf(scope, kind),
          value: jsonValueSchema.parse(value),
          schemas: scope.catalog.schemas,
        });
      const shape = {
        at: [1, "a"],
        only: ["x"],
        none: [],
        sized: { s: 1 },
        mail: "a@b.example",
        framed: "<\nb>",
        tree: { name: "r", children: [{ name: "c", children: [] }] },
      };
      expect(fits("Shape", shape)).toBeUndefined();
      expect(fits("Shape", { ...shape, extra: 1 })).toBeUndefined();
      for (const [member, value] of [
        ["at", ["a", 1]],
        ["at", [1]],
        ["at", [1, "a", "b"]],
        ["only", []],
        ["none", [1]],
        ["absent", 1],
        ["sized", { l: 1 }],
        ["mail", "nobody"],
        ["framed", "<a>"],
        ["framed", "b>"],
        ["framed", "<b"],
        ["tree", { name: "r", children: [{}] }],
        ["extra", "one"],
      ] as const)
        expect(
          fits("Shape", { ...shape, [member]: value }),
          `${member}: ${JSON.stringify(value)}`,
        ).toMatch(new RegExp(member, "u"));
      const loop = { name: "r", children: [{ name: "c", children: [] }] };
      expect(fits("Loop", loop)).toBeUndefined();
      expect(fits("Loop", { name: "r", children: [{ name: 1 }] })).toMatch(
        /children\/0/u,
      );
    } finally {
      await store.close();
    }
  });

  it.each([
    ["an unknown kind", { kinds: ["Robot"] }, /no node or edge kind Robot/u],
    [
      "an edge without its endpoints",
      { kinds: ["Person", "memberOf"] },
      /memberOf connects no exposed node kinds/u,
    ],
    [
      "an inexact version",
      { package: { ...identity, version: "v1" } },
      /semantic version/u,
    ],
  ])("refuses %s before serving anything", async (_name, options, reason) => {
    await withStore(openSqliteGraph(), (store) => {
      expect(() => scopeOf(store, options)).toThrow(reason);
      return Promise.resolve();
    });
  });

  it.each([
    [
      "a value with no JSON form",
      "Clock",
      { at: z.date() },
      /Clock.at has no JSON representation/u,
    ],
    [
      "a transformed value",
      "Size",
      { n: z.string().transform((v) => v.length) },
      /Size.n has no JSON/u,
    ],
    [
      "a tuple with an open tail",
      "Path",
      { points: z.array(z.tuple([z.int()], z.string())) },
      /Path.points.* open tail/u,
    ],
    [
      "a pattern whose flag would be lost",
      "Code",
      { code: z.string().regex(/^a/iu) },
      /Code.code matches .* has no flags/u,
    ],
    [
      "a union of which one option alone may fit",
      "Either",
      { x: z.xor([z.string(), z.number()]) },
      /Either.x takes exactly one/u,
    ],
    [
      "keys held to a pattern",
      "Map",
      { byCode: z.record(z.string().min(2), z.int()) },
      /Map.byCode constrains its keys/u,
    ],
    [
      "an intersection",
      "Both",
      {
        x: z.intersection(
          z.record(z.string(), z.int()),
          z.object({ a: z.int() }),
        ),
      },
      /Both.x is an intersection/u,
    ],
    ["a reserved name", "sys", { title: z.string() }, /Kind sys cannot name/u],
    [
      "a name that is no local name",
      "two words",
      { title: z.string() },
      /cannot name a BDP type/u,
    ],
  ])("refuses a kind with %s", async (_name, kind, shape, reason) => {
    const node = defineNode(kind, { schema: z.object(shape) });
    const store = await createLocalSqliteStore(
      defineGraph({
        id: "refused",
        nodes: { [kind]: { type: node } },
        edges: {},
      }),
      { fulltext: false },
    );
    try {
      expect(() => scopeOf(store)).toThrow(reason);
    } finally {
      await store.close();
    }
  });

  it("refuses an edge whose own property would hide an endpoint", async () => {
    const Node = defineNode("Node", { schema: z.object({}) });
    const link = defineEdge("link", {
      schema: z.object({ source: z.string() }),
    });
    const store = await createLocalSqliteStore(
      defineGraph({
        id: "clash",
        nodes: { Node: { type: Node } },
        edges: { link: { type: link, from: [Node], to: [Node] } },
      }),
      { fulltext: false },
    );
    try {
      expect(() => scopeOf(store)).toThrow(/link has a source property/u);
    } finally {
      await store.close();
    }
  });
});

describe.each(engines)("the graph scope on $name", (engine) => {
  it("serves nodes and edges by kind and key, under the package's authority", async () => {
    await withStore(seeded(engine.open), async (store) => {
      const { send } = serve({ store: scopeOf(store) });
      const edge = await bodyOf(
        await send("memberOf/m1", accepting(JSON_TYPE)),
        resourceSchema,
      );
      expect(edge).toMatchObject({
        id: { id: "memberOf/m1" },
        type: "memberOf",
        authority: identity.authority,
        body: {
          source: { id: "Person/alice" },
          target: { id: "Team/graph" },
          role: "lead",
          since: 2024,
        },
        storageClass: "durable",
      });
      expect(edge.id.rev).toBeUndefined();
      expect(await (await send("Person/bob")).text()).toContain("nickname: B");
      for (const path of ["Person/carol", "Team/alice", "Robot/x", "Person"])
        await expectProblem(await send(path), {
          status: 404,
          code: "resource-not-found",
        });
    });
  });

  it("offers a read-only scope its safe operations alone, and no revisions", async () => {
    await withStore(seeded(engine.open), async (store) => {
      const scope = scopeOf(store);
      expect(scope.capabilities).toStrictEqual({
        scope: {
          storageClasses: ["durable"],
          revisionModel: "unversioned",
          idModel: "reusable",
          adHoc: false,
          provenance: false,
        },
        intrinsics: {
          show: { expand: true },
          list: {},
          types: {},
          operations: {},
          export: { history: false, dataOnly: true },
          call: {},
        },
      });
      const { send } = serve({ store: scope });
      await expectProblem(await send("Person/alice?revision=r"), {
        status: 400,
        code: "invalid-parameter",
      });
      for (const [path, init] of [
        ["Person/alice/-/revisions", {}],
        ["-/changes", {}],
        ["-/import", { method: "POST" }],
      ] as const)
        await expectProblem(await send(path, init), {
          status: 501,
          code: "capability-not-supported",
        });
      const operations = await bodyOf(
        await send("-/operations", accepting(JSON_TYPE)),
        z.array(resourceSchema),
      );
      expect(
        operations.map(({ id }) => id.id).toSorted(compareCodePoints),
      ).toStrictEqual([
        "sys/packages/core/export",
        "sys/packages/core/invoke",
        "sys/packages/core/list",
        "sys/packages/core/operations",
        "sys/packages/core/show",
        "sys/packages/core/types",
        "sys/packages/stdlib/count",
        "sys/packages/stdlib/graph",
        "sys/packages/stdlib/groupCount",
        "sys/packages/stdlib/query",
        "sys/packages/stdlib/search",
      ]);
      expect(operations[0]?.id.rev).toBeUndefined();
    });
  });

  it("reports a closed store as a fault of the declared engine", async () => {
    for (const [kind, status] of [
      ["embedded", 500],
      ["server", 502],
    ] as const) {
      const store = await engine.open();
      const scope = scopeOf(store, { engine: kind });
      await store.close();
      const failure = await scope
        .get({ id: resourceIdSchema.parse("Person/alice") })
        .catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(AppError);
      expect(failure).toMatchObject({
        kind: status === 500 ? "internal" : "upstream",
      });
    }
  });
});

// Fragments that compose TypeGraph ids BDP cannot address: dot segments, empty
// segments, backslashes and control characters, beside ones it can.
const idFragment = fc.oneof(
  fc.constantFrom(
    ".",
    "..",
    "/",
    "\\",
    "\t",
    "-",
    "%2F",
    "~",
    "\uE000",
    "\u{10000}",
  ),
  fc.string({ unit: "grapheme", minLength: 1, maxLength: 3 }),
);
const graphId = fc
  .array(idFragment, { minLength: 1, maxLength: 3 })
  .map((fragments) => fragments.join(""));
const isResourceId = (id: string): boolean =>
  resourceIdSchema.safeParse(id).success;

describe("the graph scope's addressing", () => {
  it("lists, each once and in code point order, exactly the records GET serves at their IDs", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(graphId, { maxLength: 12 }),
        fc.uniqueArray(
          fc.record({ id: graphId, from: fc.nat(), to: fc.nat() }),
          {
            maxLength: 12,
            selector: (edge) => edge.id,
          },
        ),
        fc.integer({ min: 1, max: 7 }),
        async (people, acquaintances, limit) => {
          await withStore(openSqliteGraph(), async (store: GraphStore) => {
            for (const id of people)
              await store.nodes.Person.create(person("p"), { id });
            const edges =
              people.length === 0 ?
                []
              : acquaintances.map(({ id, from, to }) => ({
                  id,
                  from: requireDefined(people[from % people.length], "source"),
                  to: requireDefined(people[to % people.length], "target"),
                }));
            for (const { id, from, to } of edges)
              await store.edges.knows.create(
                { kind: "Person", id: from },
                { kind: "Person", id: to },
                {},
                { id },
              );
            const scope = scopeOf(store, { kinds: ["Person", "knows"] });
            const { send } = serve({ store: scope });
            const everything = (await listed(scope)).map(({ id }) => id.id);
            expect(
              (await listed(scope, limit)).map(({ id }) => id.id),
            ).toStrictEqual(everything.slice(0, limit));
            expect(await walked(scope, limit)).toStrictEqual(everything);
            const isEven = (id: string): boolean => id.length % 2 === 0;
            expect(
              await walked(scope, limit, ({ id }) => isEven(id.id)),
            ).toStrictEqual(everything.filter(isEven));
            const ids = everything.filter((id) => !id.startsWith("sys/"));
            expect(ids).toStrictEqual(ids.toSorted(compareCodePoints));
            expect(new Set(ids).size).toBe(ids.length);
            const expected = [
              ...people.map((id) => `Person/${id}`).filter(isResourceId),
              ...edges
                .filter(
                  ({ id, from, to }) =>
                    isResourceId(`knows/${id}`) &&
                    isResourceId(`Person/${from}`) &&
                    isResourceId(`Person/${to}`),
                )
                .map(({ id }) => `knows/${id}`),
            ];
            expect(ids).toStrictEqual(expected.toSorted(compareCodePoints));
            for (const id of [
              ...people.map((key) => `Person/${key}`),
              ...edges.map(({ id: key }) => `knows/${key}`),
            ]) {
              const served = await send(
                new URL(localUrl(SCOPE_URL, id)).pathname.slice(
                  new URL(SCOPE_URL).pathname.length,
                ),
                accepting(JSON_TYPE),
              );
              // A dot segment resolves away in the URL, so it reaches
              // another resource or none.
              const resource =
                served.status === 200 ?
                  resourceSchema.safeParse(await served.json()).data
                : undefined;
              expect({
                id,
                serves:
                  resource !== undefined &&
                  isLive(resource) &&
                  resource.id.id === id,
              }).toStrictEqual({ id, serves: ids.includes(id) });
            }
          });
        },
      ),
      { numRuns: propertyRuns({ ci: 40, local: 60 }) },
    );
  });
});
