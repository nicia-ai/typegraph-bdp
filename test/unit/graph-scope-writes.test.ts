import { randomUUID } from "node:crypto";

import {
  asNodeId,
  createAdapterStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
  type Store,
  subClassOf,
} from "@nicia-ai/typegraph";
import { createPostgresBackend } from "@nicia-ai/typegraph/adapters/drizzle/postgres";
import { createLocalPgliteStore } from "@nicia-ai/typegraph/postgres/pglite";
import { createLocalSqliteStore } from "@nicia-ai/typegraph/sqlite/local";
import { drizzle } from "drizzle-orm/node-postgres";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  createGraphScope,
  type GraphScopeOptions,
  replayIndexes,
  replayNodes,
} from "../../src/adapters/graph-scope.ts";
import { resourceSchema } from "../../src/contracts.ts";
import { replySchema } from "../../src/contracts/calls.ts";
import { importReportSchema } from "../../src/contracts/transfer.ts";
import { compareCodeUnits } from "../../src/domain/compare.ts";
import {
  accepting,
  bodyOf,
  callPath,
  expectProblem,
  JSON_TYPE,
  JSONL_TYPE,
  jsonRequest,
  linesOf,
  PAGE_TYPE,
  serve,
  type Served,
} from "./http-fixture.ts";
import {
  postgresDatabases,
  withScratchLocation,
  withStore,
} from "./storage-engines.ts";

// A graph with everything a write can run into: a subclass, a unique name, a
// default, an optional property, a kind whose edges go with it and one whose
// edges hold it, and the replay kinds.
const Org = defineNode("Org", {
  schema: z.object({ name: z.string().min(1) }),
});
const Company = defineNode("Company", {
  schema: z.object({
    name: z.string().min(1),
    vat: z.string().optional(),
    size: z.int().default(1),
  }),
});
const Person = defineNode("Person", { schema: z.object({ name: z.string() }) });
const worksAt = defineEdge("worksAt", {
  schema: z.object({ role: z.string().optional() }),
});
const knows = defineEdge("knows", { schema: z.object({}) });
const workGraph = defineGraph({
  id: "work",
  nodes: {
    Org: { type: Org },
    Company: {
      type: Company,
      unique: [
        {
          name: "company_name",
          fields: ["name"],
          scope: "kind",
          collation: "binary",
        },
      ],
    },
    Person: { type: Person, onDelete: "cascade" },
    ...replayNodes,
  },
  edges: {
    worksAt: { type: worksAt, from: [Person], to: [Org] },
    knows: { type: knows, from: [Person], to: [Person] },
  },
  ontology: [subClassOf(Company, Org)],
  indexes: [...replayIndexes],
});

type Engine = Readonly<{
  name: string;
  kind: GraphScopeOptions["engine"];
  // Two stores opened at one location are two connections to one graph.
  open: (location?: string) => Promise<Store<typeof workGraph>>;
}>;

const sqlite: Engine = {
  name: "SQLite",
  kind: "embedded",
  open: (path) =>
    createLocalSqliteStore(workGraph, {
      ...(path === undefined ? {} : { path }),
      fulltext: false,
      // Connections here share a thread, so none may wait on another.
      pragmas: { busyTimeoutMs: 0 },
    }),
};
const pglite: Engine = {
  name: "PGlite",
  kind: "embedded",
  open: () =>
    createLocalPgliteStore(workGraph, { fulltext: false, vector: false }),
};
const postgresOn = ({
  openPool,
}: NonNullable<typeof postgresDatabases>): Engine => ({
  name: "PostgreSQL",
  kind: "server",
  open: async (location = randomUUID()) => {
    const pool = await openPool(location);
    const [store] = await createAdapterStoreWithSchema(
      workGraph,
      createPostgresBackend(drizzle({ client: pool }), {
        fulltext: false,
        vector: false,
      }),
    );
    return store;
  },
});
const servers =
  postgresDatabases === undefined ? [] : [postgresOn(postgresDatabases)];
const engines = [sqlite, pglite, ...servers];

type WorkStore = Store<typeof workGraph>;

const authority = "urn:example:work:1";
const scopeOf = (
  store: WorkStore,
  options: Partial<Omit<GraphScopeOptions, "store">> = {},
) =>
  createGraphScope({
    store,
    package: { name: "work", authority, version: "1.0.0" },
    engine: "embedded",
    access: "write",
    ...options,
  });

const call = async (
  { send }: Served,
  member: string,
  request: Readonly<Record<string, unknown>>,
) => bodyOf(await send(callPath(member), jsonRequest(request)), replySchema);

const create = (
  served: Served,
  input: Readonly<{ id: string; type: string; body: unknown }>,
  request: Readonly<Record<string, unknown>> = {},
) =>
  call(served, "create", {
    ...request,
    arguments: {
      type: input.type,
      authority,
      body: input.body,
      requestedId: { kind: "exact", value: input.id },
    },
  });

const show = async ({ send }: Served, id: string) =>
  bodyOf(await send(id, accepting(JSON_TYPE)), resourceSchema);

type Settled = z.output<typeof replySchema>;
const kindsOf = (replies: ReadonlyArray<Settled>): ReadonlyArray<string> =>
  replies.map(({ outcome }) => outcome.kind).toSorted(compareCodeUnits);

const succeeded = { outcome: { kind: "success" } };
const faulted = (code: string) => ({
  outcome: { kind: "fault", problem: { code } },
});

const walkSchema = z.strictObject({
  nodes: z.array(
    z.strictObject({
      resource: z.strictObject({ id: z.string() }),
      depth: z.int(),
      representation: z.unknown().optional(),
    }),
  ),
  edges: z.array(z.unknown()),
});

const populate = async (served: Served): Promise<void> => {
  for (const input of [
    { id: "Company/acme", type: "Company", body: { name: "Acme", vat: "1" } },
    { id: "Person/ann", type: "Person", body: { name: "Ann" } },
    { id: "Person/bo", type: "Person", body: { name: "Bo" } },
    {
      id: "worksAt/w1",
      type: "worksAt",
      body: {
        source: { id: "Person/ann" },
        target: { id: "Company/acme" },
        role: "cto",
      },
    },
    {
      id: "knows/k1",
      type: "knows",
      body: { source: { id: "Person/ann" }, target: { id: "Person/bo" } },
    },
  ])
    expect({ id: input.id, ...(await create(served, input)) }).toMatchObject(
      succeeded,
    );
};

describe.each(engines)("a writable graph scope on $name", ({ open }) => {
  it("creates, updates and deletes the application's own nodes and edges", async () => {
    await withStore(open(), async (store) => {
      const served = serve({ store: scopeOf(store) });
      await populate(served);
      expect(
        await store.nodes.Company.getById(asNodeId<typeof Company>("acme")),
      ).toMatchObject({
        name: "Acme",
        vat: "1",
        size: 1,
      });
      // What the graph filled in is served, not what was sent.
      expect((await show(served, "Company/acme")).body).toStrictEqual({
        name: "Acme",
        vat: "1",
        size: 1,
      });
      expect(await show(served, "worksAt/w1")).toMatchObject({
        body: { target: { id: "Company/acme" }, role: "cto" },
      });
      expect(
        await call(served, "update", {
          arguments: {
            target: { id: "Company/acme" },
            body: { kind: "replace", value: { name: "Acme 2", size: 9 } },
          },
        }),
      ).toMatchObject(succeeded);
      expect((await show(served, "Company/acme")).body).toStrictEqual({
        name: "Acme 2",
        size: 9,
      });
    });
  });

  it("serves a subclass once, as itself, wherever its superclass is named", async () => {
    await withStore(open(), async (store) => {
      const served = serve({ store: scopeOf(store) });
      await populate(served);
      const [, ...records] = await linesOf(
        await served.send("-/export", accepting(JSONL_TYPE)),
        z.looseObject({}),
      );
      expect(
        records.flatMap((record) => {
          const { data } = resourceSchema.safeParse(record);
          return data === undefined ? [] : [data.id.id];
        }),
      ).toStrictEqual([
        "Company/acme",
        "Person/ann",
        "Person/bo",
        "knows/k1",
        "worksAt/w1",
      ]);
      await expectProblem(await served.send("Org/acme"), {
        status: 404,
        code: "resource-not-found",
      });
    });
  });

  it("keeps edges that hold a node, and takes along the ones that follow it", async () => {
    await withStore(open(), async (store) => {
      const served = serve({ store: scopeOf(store) });
      await populate(served);
      expect(
        await call(served, "delete", {
          arguments: { target: { id: "Company/acme" } },
        }),
      ).toMatchObject(faulted("referential-integrity"));
      expect(await store.nodes.Company.count()).toBe(1);
      expect(
        await call(served, "delete", {
          arguments: { target: { id: "Person/ann" }, cascade: true },
        }),
      ).toMatchObject(succeeded);
      expect(await store.edges.worksAt.count()).toBe(0);
      expect(await store.edges.knows.count()).toBe(0);
      expect(await store.nodes.Person.count()).toBe(1);
    });
  });

  it("walks edges both ways through a cycle, reading each node once", async () => {
    await withStore(open(), async (store) => {
      const served = serve({ store: scopeOf(store) });
      await populate(served);
      const knowing = (id: string, from: string, to: string) => ({
        id,
        type: "knows",
        body: { source: { id: from }, target: { id: to } },
      });
      for (const input of [
        knowing("knows/k2", "Person/bo", "Person/ann"),
        knowing("knows/k3", "Person/bo", "Person/bo"),
      ])
        expect(await create(served, input)).toMatchObject(succeeded);
      const walk = async (args: Readonly<Record<string, unknown>>) => {
        const reply = await bodyOf(
          await served.send(
            "sys/packages/stdlib/graph/-/call",
            jsonRequest({ arguments: args }),
          ),
          z.looseObject({ outcome: z.looseObject({ value: walkSchema }) }),
        );
        return reply.outcome.value;
      };
      const { nodes, edges } = await walk({
        roots: [{ id: "Person/ann" }],
        direction: "both",
        depth: 9,
        rootSelect: { include: ["/body/name"] },
      });
      expect(
        nodes.map(({ resource, depth }) => [resource.id, depth]),
      ).toStrictEqual([
        ["Person/ann", 0],
        ["knows/k1", 1],
        ["knows/k2", 1],
        ["worksAt/w1", 1],
        ["Company/acme", 2],
        ["Person/bo", 2],
        ["knows/k3", 3],
      ]);
      // Two endpoints for each of the four edges, the cycle's included.
      expect(edges).toHaveLength(8);
      expect(
        nodes.map(({ representation }) => representation !== undefined),
      ).toStrictEqual([true, false, false, false, false, false, false]);
      expect(
        (
          await walk({
            roots: [{ id: "Person/ann" }],
            direction: "in",
            depth: 1,
            edgeTypes: ["source"],
          })
        ).nodes,
      ).toHaveLength(3);
    });
  });

  it.each([
    [
      "a duplicate of a unique property",
      { id: "Company/other", type: "Company", body: { name: "Acme" } },
      "validation-failed",
    ],
    [
      "a value the graph's schema refuses",
      { id: "Org/none", type: "Org", body: { name: "" } },
      "validation-failed",
    ],
    [
      "an ID under another kind",
      { id: "Person/x", type: "Org", body: { name: "X" } },
      "validation-failed",
    ],
    [
      "an edge to nothing",
      {
        id: "worksAt/w2",
        type: "worksAt",
        body: { source: { id: "Person/ann" }, target: { id: "Org/none" } },
      },
      "referential-integrity",
    ],
  ])("refuses %s and writes nothing", async (_name, input, code) => {
    await withStore(open(), async (store) => {
      const served = serve({ store: scopeOf(store) });
      await populate(served);
      const before = await Promise.all([
        store.nodes.Company.count(),
        store.nodes.Org.count(),
        store.edges.worksAt.count(),
      ]);
      expect(await create(served, input)).toMatchObject(faulted(code));
      expect(
        await Promise.all([
          store.nodes.Company.count(),
          store.nodes.Org.count(),
          store.edges.worksAt.count(),
        ]),
      ).toStrictEqual(before);
    });
  });

  it("replays a keyed Call, a refused one included, and runs neither twice", async () => {
    await withStore(open(), async (store) => {
      const served = serve({ store: scopeOf(store) });
      const ann = { id: "Person/ann", type: "Person", body: { name: "Ann" } };
      const first = await create(served, ann, { idempotencyKey: "one" });
      expect(first).toMatchObject(succeeded);
      expect(
        await create(served, ann, { idempotencyKey: "one" }),
      ).toStrictEqual(first);
      const refused = await create(served, ann, { idempotencyKey: "two" });
      expect(refused).toMatchObject(faulted("identity-taken"));
      await store.nodes.Person.delete(asNodeId<typeof Person>("ann"));
      expect(
        await create(served, ann, { idempotencyKey: "two" }),
      ).toStrictEqual(refused);
      expect(await store.nodes.Person.count()).toBe(0);
    });
  });

  it("takes back what a refused Call wrote, and saves the refusal under its key", async () => {
    await withStore(open(), async (store) => {
      const served = serve({
        store: scopeOf(store, {
          invariants: {
            Person: () => ({ code: "validation-failed", detail: "No people" }),
          },
        }),
      });
      const ann = { id: "Person/ann", type: "Person", body: { name: "Ann" } };
      const refused = await create(served, ann, { idempotencyKey: "one" });
      expect(refused).toMatchObject(faulted("validation-failed"));
      expect(await store.nodes.Person.count()).toBe(0);
      const lenient = serve({ store: scopeOf(store) });
      expect(
        await create(lenient, ann, { idempotencyKey: "one" }),
      ).toStrictEqual(refused);
      expect(await store.nodes.Person.count()).toBe(0);
    });
  });

  it("exports what another graph imports, all of it or none", async () => {
    await withStore(open(), async (source) => {
      const from = serve({ store: scopeOf(source) });
      await populate(from);
      const file = await (
        await from.send("-/export", accepting(JSONL_TYPE))
      ).text();
      await withStore(open(), async (target) => {
        const into = serve({ store: scopeOf(target) });
        const send = (query: string, body = file) =>
          into.send(`-/import${query}`, {
            method: "POST",
            headers: {
              "content-type": JSONL_TYPE,
              accept: JSON_TYPE,
            },
            body,
          });
        expect((await send("?dryRun=true")).status).toBe(200);
        expect(await target.nodes.Person.count()).toBe(0);
        const report = await send("");
        expect(report.status).toBe(200);
        expect(await bodyOf(report, importReportSchema)).toMatchObject({
          created: 5,
          conflicts: [],
        });
        for (const id of ["Company/acme", "worksAt/w1", "knows/k1"])
          expect((await show(into, id)).body).toStrictEqual(
            (await show(from, id)).body,
          );
      });
    });
  });
});

describe("what a graph scope offers", () => {
  const { open } = sqlite;

  it("takes current data alone, and nothing ad hoc", async () => {
    await withStore(open(), async (source) => {
      const from = serve({ store: scopeOf(source) });
      await populate(from);
      const lines = (await (await from.send("-/export?dataOnly=true")).text())
        .trimEnd()
        .split("\n");
      expect(lines[0]).toContain(`"authority":"${authority}"`);
      await withStore(open(), async (target) => {
        const into = serve({ store: scopeOf(target) });
        const send = (query: string, body: ReadonlyArray<string>) =>
          into.send(`-/import${query}`, {
            method: "POST",
            headers: { "content-type": JSONL_TYPE },
            body: body.map((line) => `${line}\n`).join(""),
          });
        const adHoc = [
          ...lines.slice(0, -1),
          '{"id":{"id":"n"},"type":"Person","body":{"name":"N"}}',
          `{"kind":"export-end","count":${lines.length - 1}}`,
        ];
        for (const policy of ["fail", "skip", "replace"])
          await expectProblem(await send(`?conflict=${policy}`, adHoc), {
            status: 501,
            code: "capability-not-supported",
          });
        expect(await target.nodes.Person.count()).toBe(0);
        expect(
          await bodyOf(await send("", lines), importReportSchema),
        ).toMatchObject({ created: 5, conflicts: [] });
        expect(await target.nodes.Person.count()).toBe(2);
      });
    });
  });

  it("refuses a revision guard before it dispatches", async () => {
    await withStore(open(), async (store) => {
      const { send } = serve({ store: scopeOf(store) });
      await expectProblem(
        await send(
          callPath("delete"),
          jsonRequest({
            arguments: { target: { id: "Person/a" }, ifRevision: "r" },
          }),
        ),
        { status: 501, code: "capability-not-supported" },
      );
    });
  });

  it("refuses a Core Alias, which it has no way to keep", async () => {
    await withStore(open(), async (store) => {
      const { outcome } = await call(
        serve({ store: scopeOf(store) }),
        "create",
        {
          arguments: {
            type: "core/Alias",
            body: { target: { id: "Person/a" } },
          },
        },
      );
      expect(outcome).toMatchObject({
        kind: "fault",
        problem: { status: 501, code: "capability-not-supported" },
      });
    });
  });

  it("refuses a key when the graph keeps no replies, and pages a safe Call from memory", async () => {
    await withStore(open(), async (store) => {
      const { send } = serve({ store: scopeOf(store, { access: "read" }) });
      await expectProblem(
        await send(
          callPath("list"),
          jsonRequest({ arguments: {}, idempotencyKey: "k" }),
        ),
        { status: 501, code: "capability-not-supported" },
      );
      const page = await send(`${callPath("list")}?bdp-page-size=1`, {
        method: "POST",
        headers: { "content-type": JSON_TYPE, accept: PAGE_TYPE },
        body: JSON.stringify({ arguments: {} }),
      });
      expect(page.status).toBe(200);
      expect(page.headers.get("content-type")).toBe(PAGE_TYPE);
    });
  });

  it("names an unnamed package after its definition", async () => {
    await withStore(open(), (store) => {
      const authorityOf = (kinds?: ReadonlyArray<string>) =>
        [
          ...scopeOf(store, {
            package: { name: "work", version: "1.0.0" },
            ...(kinds === undefined ? {} : { kinds }),
          }).catalog.types.values(),
        ].find(({ type }) => type.type === "Person")?.type.authority;
      expect(authorityOf()).toMatch(/^urn:bdp:definition:/u);
      expect(authorityOf()).toBe(authorityOf());
      expect(authorityOf(["Person"])).not.toBe(authorityOf());
      return Promise.resolve();
    });
  });

  it("refuses code for writes it does not offer", async () => {
    await withStore(open(), (store) => {
      expect(() => scopeOf(store, { access: "read", writes: {} })).toThrow(
        /only reads/u,
      );
      return Promise.resolve();
    });
  });
});

describe.each([sqlite, ...servers])(
  "two connections to one graph on $name",
  ({ open, kind }) => {
    it("lets one of them win a guarded write, a key and an ID", async () => {
      await withScratchLocation(async (path) => {
        await withStore(open(path), async (one) => {
          await withStore(open(path), async (two) => {
            const scopes = [one, two].map((store) =>
              serve({ store: scopeOf(store, { engine: kind }) }),
            );
            const race = (
              run: (served: Served, index: number) => Promise<Settled>,
            ) => Promise.all(scopes.map(run));
            for (let round = 0; round < 10; round += 1) {
              const id = `Person/p${String(round)}`;
              const input = { id, type: "Person", body: { name: "new" } };
              const created = await race((served) => create(served, input));
              expect(kindsOf(created)).toStrictEqual(["fault", "success"]);
              const renamed = await race((served, index) =>
                call(served, "update", {
                  arguments: {
                    target: { id },
                    body: {
                      kind: "replace",
                      value: { name: `by ${String(index)}` },
                    },
                    precondition: [
                      {
                        kind: "compare",
                        field: ["body", "name"],
                        op: "eq",
                        value: "new",
                      },
                    ],
                  },
                }),
              );
              expect(kindsOf(renamed)).toStrictEqual(["fault", "success"]);
              const [first, second] = await race((served) =>
                create(
                  served,
                  { ...input, id: `${id}/keyed` },
                  { idempotencyKey: `key-${String(round)}` },
                ),
              );
              expect(first).toMatchObject(succeeded);
              expect(second).toStrictEqual(first);
            }
          });
        });
      });
    });
  },
);
