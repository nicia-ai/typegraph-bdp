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
  JSON_SCHEMA_DIALECT,
  nodeTypeSchema,
  relationshipTypeSchema,
} from "../../src/adapters/graph-scope/type-schemas.ts";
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
import { coreSchema } from "./conformance-model.ts";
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
// The types document, named under the scope's own URL so it is absolute.
const typesAuthority = { scope: baseUrl, id: "types" };

// More pages than any listing here can take; reaching it means a cursor stopped advancing.
const MAX_PAGES = 50;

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
  options: Partial<Omit<GraphScopeOptions, "store" | "baseUrl">> = {},
) {
  const service = createGraphScope({
    store,
    baseUrl,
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
  // Each page continues at the same URL, with the same window size, until a
  // page carries no cursor.
  let path = `-/enumerate?${query}`;
  for (;;) {
    const { status, body } = await send(path);
    expect({ status, body }).toMatchObject({ status: 200 });
    const page = pageSchema.parse(body);
    expect(page.items.length).toBeLessThanOrEqual(limit);
    items.push(...page.items);
    expect(items.length).toBeLessThan(MAX_PAGES * 10);
    if (page.cursor === undefined) return items;
    path = `-/enumerate?limit=${String(limit)}&after=${encodeURIComponent(page.cursor)}`;
  }
}

// Validates a value against one definition of a published JSON Schema document.
const definitionIn = (
  document: Readonly<Record<string, unknown>>,
  definition: string,
): z.ZodType =>
  z.fromJSONSchema({ ...document, $ref: `#/$defs/${definition}` });

describe("the graph scope's type package", () => {
  it("publishes each exposed kind's JSON Schema, and every served record satisfies its type's", async () => {
    await withStore(seeded(engines[0].open), async (store) => {
      const { send } = await serve(store);
      const { status, body } = await send("types");
      expect(status).toBe(200);
      const resource = resourceSchema.parse(body);
      expect(resource).toMatchObject({
        type: "json-schema",
        metadata: { version: "1.2.0" },
        storageClass: "intrinsic",
      });
      const document = z
        .strictObject({
          $schema: z.literal(JSON_SCHEMA_DIALECT),
          $defs: z.record(z.string(), z.looseObject({})),
        })
        .parse(resource.body);
      expect(Object.keys(document.$defs).toSorted()).toEqual([
        "knows",
        "member-of",
        "person",
        "team",
      ]);
      for (const [path, schema] of Object.entries(document.$defs)) {
        const served = resourceSchema.parse((await send(`types/${path}`)).body);
        expect({ path, body: served.body }).toEqual({
          path,
          body: { $schema: JSON_SCHEMA_DIALECT, ...schema },
        });
      }
      expect((await send("types/person")).body).toMatchObject({
        type: "json-schema",
        metadata: { description: "Someone on a team" },
      });
      const records = (await drain(send, "limit=2")).filter(
        ({ id }) => id.id !== "types" && !id.id.startsWith("types/"),
      );
      expect(records.map(({ id }) => id.id).toSorted()).toEqual([
        "knows/k1",
        "member-of/m1",
        "person/alice",
        "person/bob",
        "team/graph",
      ]);
      for (const record of records) {
        expect(record.authority).toEqual(typesAuthority);
        const verdict = definitionIn(document, record.type).safeParse(
          record.body,
        );
        expect({ id: record.id.id, error: verdict.error }).toEqual({
          id: record.id.id,
          error: undefined,
        });
      }
      const membership = requireDefined(
        records.find(({ id }) => id.id === "member-of/m1"),
        "the membership",
      );
      const memberOf = definitionIn(document, "member-of");
      expect(
        memberOf.safeParse({
          ...z.looseObject({}).parse(membership.body),
          target: { id: "person/bob" },
        }).success,
      ).toBe(false);
      expect(
        definitionIn(document, "person").safeParse({
          ...person("carol"),
          email: "not an address",
        }).success,
      ).toBe(false);
    });
  });

  it("keeps formats, bounds, optionality, nullability, enums and nested records", () => {
    expect(
      nodeTypeSchema({ kind: "Person", schema: Person.schema }),
    ).toMatchObject({
      type: "object",
      required: ["name", "email", "status", "nickname", "tags", "profile"],
      additionalProperties: false,
      properties: {
        name: { type: "string", minLength: 1 },
        email: { type: "string", format: "email" },
        age: { type: "integer", minimum: 0 },
        status: { type: "string", enum: ["active", "away"] },
        nickname: { type: ["string", "null"] },
        tags: { type: "array", items: { type: "string" }, maxItems: 5 },
        profile: {
          type: "object",
          required: ["bio"],
          additionalProperties: false,
          properties: {
            bio: { type: "string" },
            links: { type: "array", items: { type: "string", format: "uri" } },
          },
        },
      },
    });
  });

  it("describes TypeGraph embeddings, open records and relationship endpoints", () => {
    const { $schema: _dialect, ...counts } = z.toJSONSchema(
      z.record(z.string(), z.int()),
      { io: "output" },
    );
    expect(
      nodeTypeSchema({
        kind: "Doc",
        schema: z.object({
          vector: embedding(3),
          extra: z.looseObject({}),
          counts: z.record(z.string(), z.int()),
        }),
      })["properties"],
    ).toEqual({
      vector: {
        type: "array",
        items: { type: "number" },
        minItems: 3,
        maxItems: 3,
      },
      extra: { type: "object", properties: {}, additionalProperties: {} },
      counts,
    });
    const relationship = relationshipTypeSchema({
      kind: "memberOf",
      schema: z.object({ since: z.int() }),
      sources: ["person"],
      targets: ["team", "person", "team"],
    });
    const endpoint = (pattern: string) => ({
      type: "object",
      properties: { id: { type: "string", pattern } },
      required: ["id"],
      additionalProperties: false,
    });
    expect(relationship).toMatchObject({
      required: ["since", "source", "target"],
      properties: {
        source: endpoint(String.raw`^(?:person)\/`),
        target: endpoint(String.raw`^(?:team|person)\/`),
      },
    });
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
            baseUrl,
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
        nodeTypeSchema({ kind: "Clock", schema: z.object({ at: z.date() }) }),
      ).toThrow("Clock.at has no JSON representation");
      expect(() =>
        nodeTypeSchema({
          kind: "Size",
          schema: z.object({
            n: z.string().transform((value) => value.length),
          }),
        }),
      ).toThrow("Size.n has no JSON representation");
      expect(() =>
        relationshipTypeSchema({
          kind: "link",
          schema: z.object({ source: z.string() }),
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
        createGraphScope({
          store,
          baseUrl,
          semVer: "1.0.0",
          engine: "embedded",
        });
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
        authority: typesAuthority,
        body: { ...person("bob"), age: 41, nickname: "B" },
      });
      expect(resourceSchema.parse(bob.body).createdAt).toBeDefined();
      const membership = await send("member-of/m1");
      expect(membership.body).toMatchObject({
        id: { id: "member-of/m1" },
        type: "member-of",
        authority: typesAuthority,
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
        `where=${encodeURIComponent(JSON.stringify([{ kind: "is-type", type: { type: "person" } }]))}&limit=1`,
      );
      expect(people.map((resource) => resource.id.id)).toEqual([
        "person/alice",
        "person/bob",
      ]);
      const byAuthority = async (authority: unknown) =>
        (
          await drain(
            send,
            `where=${encodeURIComponent(JSON.stringify([{ kind: "is-type", type: { type: "person", authority } }]))}`,
          )
        ).map((resource) => resource.id.id);
      expect(await byAuthority(typesAuthority)).toEqual([
        "person/alice",
        "person/bob",
      ]);
      // A relative authority resolves in this scope, so it names the same document.
      expect(await byAuthority({ id: "types" })).toEqual([
        "person/alice",
        "person/bob",
      ]);
      expect(
        await byAuthority({
          scope: "https://other.example.test/",
          id: "types",
        }),
      ).toEqual([]);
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
      const first = pageSchema.parse((await send("-/enumerate?limit=1")).body);
      const cursor = requireDefined(first.cursor, "Cursor missing");
      const typed = encodeURIComponent(
        JSON.stringify([{ kind: "is-type", type: { type: "team" } }]),
      );
      const resume = (token: string, where = "") =>
        send(`-/enumerate?after=${encodeURIComponent(token)}${where}`);
      expect((await resume(cursor, `&where=${typed}`)).status).toBe(400);
      expect((await resume("not-a-cursor!")).status).toBe(400);
      const encode = (value: unknown) =>
        Buffer.from(JSON.stringify(value)).toString("base64url");
      const decode = <T extends z.ZodType>(token: string, schema: T) => {
        const decoded = parseJsonWith(
          Buffer.from(token, "base64url").toString(),
          schema,
        );
        if (!decoded.ok) throw new TypeError(`Undecodable cursor ${token}`);
        return decoded.value;
      };
      const issued = decode(cursor, z.looseObject({ position: z.string() }));
      const position = decode(
        issued.position,
        z.looseObject({ selection: z.string() }),
      );
      const forged = (body: unknown) =>
        encode({ ...issued, position: encode(body) });
      // A position the scope did not sign, and the same filter carried in
      // the token while the signed position names another, are refused.
      expect(
        (
          await resume(
            forged({
              selection: position.selection,
              section: "robot",
              after: "",
            }),
          )
        ).status,
      ).toBe(400);
      expect(
        (
          await resume(
            encode({
              ...issued,
              where: [{ kind: "is-type", type: { type: "team" } }],
            }),
          )
        ).status,
      ).toBe(400);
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
      const service = createGraphScope({
        store,
        baseUrl,
        semVer: "1.0.0",
        engine,
      });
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
