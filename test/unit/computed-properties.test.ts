import { describe, expect, it } from "vitest";
import { z } from "zod";

import type { TypeGraphStore } from "../../src/adapters/typegraph.ts";
import {
  isLive,
  type LiveResource,
  metadataSchema,
  type Resource,
  resourceSchema,
  type Revision,
  revisionSchema,
} from "../../src/contracts.ts";
import { memberOf } from "../../src/domain/json.ts";
import { requireDefined } from "../../src/result.ts";
import {
  core,
  coreOperation,
  exported,
  idOf,
  problemCode,
  resourceOf,
  send,
  valueOf,
  wholeLog,
} from "./core-calls.ts";
import { accepting, JSON_TYPE, serve } from "./http-fixture.ts";
import {
  everyResource,
  fullPage,
  storageEngines,
  success,
  withStore,
} from "./storage-engines.ts";

// The computed properties of the built-in packages, wherever a representation
// is served, and nowhere it is stored.

const NOW = new Date("2026-06-01T12:00:00.000Z");
const LATER = "2026-07-01T00:00:00.000Z";
const EARLIER = "2026-05-01T00:00:00.000Z";
const ADA = { id: "urn:people:ada", displayName: "Ada" };

type Members = Readonly<Record<string, unknown>>;

const create = async (
  store: TypeGraphStore,
  type: string,
  id: string,
  body: Members,
): Promise<LiveResource> => {
  const created = resourceOf(
    await core(store, "create", {
      type,
      body,
      requestedId: { kind: "exact", value: id },
    }),
  );
  return requireDefined(isLive(created) ? created : undefined, id);
};
const issue = (title: string, members: Members = {}): Members => ({
  title,
  status: "open",
  priority: 2,
  ...members,
});
const merge = (store: TypeGraphStore, id: string, value: Members) =>
  core(store, "update", {
    target: { id },
    body: { kind: "merge", value },
  });

const show = async (
  store: TypeGraphStore,
  id: string,
  revision?: Revision,
): Promise<Resource> =>
  success(
    await store.get({
      id: idOf(id),
      ...(revision === undefined ? {} : { revision }),
    }),
  );
const member = async (
  store: TypeGraphStore,
  id: string,
  name: string,
): Promise<unknown> => {
  const resource = await show(store, id);
  return memberOf(isLive(resource) ? resource.body : undefined, name);
};
const members = async (
  store: TypeGraphStore,
  id: string,
  names: ReadonlyArray<string>,
): Promise<Members> =>
  Object.fromEntries(
    await Promise.all(
      names.map(async (name) => [name, await member(store, id, name)] as const),
    ),
  );

// Only the dependency operations write `dependencies`, so a test restores them.
const restore = async (
  store: TypeGraphStore,
  records: ReadonlyArray<object>,
): Promise<ReadonlyArray<unknown>> => {
  const report = success(
    await store.import({
      mode: "current",
      conflict: "fail",
      dryRun: false,
      records: records.map((record) => resourceSchema.parse(record)),
    }),
  );
  return report.conflicts;
};
const typeAuthority = (store: TypeGraphStore, name: string): string =>
  requireDefined(
    [...store.catalog.types.values()].find(({ type }) => type.type === name)
      ?.type.authority,
    name,
  );
const issueRecord = (
  store: TypeGraphStore,
  id: string,
  body: Members,
  type = "Task",
) => ({
  id: { id },
  type,
  authority: typeAuthority(store, type),
  body: issue(id, { dependencies: [], ...body }),
});
const on = (kind: string, id: string, extra: Members = {}) => ({
  kind,
  target: { id },
  ...extra,
});
// The resource each change of the log is about, in order.
const changedIds = async (
  store: TypeGraphStore,
): Promise<ReadonlyArray<string>> =>
  (await wholeLog(store)).flatMap((event) =>
    event.kind === "call-enter" || event.kind === "call-leave" ?
      []
    : [event.subject.id],
  );
const stdlib = (store: TypeGraphStore, name: string, args: Members) =>
  send(store, idOf(`sys/packages/stdlib/${name}`), { arguments: { ...args } });
const idsOf = (value: unknown): ReadonlyArray<string> =>
  resourceSchema
    .array()
    .parse(value)
    .map(({ id }) => id.id);

const IS_READY = {
  kind: "compare",
  field: ["body", "ready"],
  op: "eq",
  value: true,
} as const;
const READY = { kind: "cond", condition: IS_READY } as const;

describe.each(storageEngines)("computed properties in $name", (engine) => {
  const opened = () => engine.open({ clock: () => NOW });

  it("serves an issue's parent, children, rollups and provenance", async () => {
    await withStore(opened(), async (store) => {
      valueOf(
        await send(store, idOf("sys/packages/core/create"), {
          arguments: {
            type: "Epic",
            body: issue("Launch"),
            requestedId: { kind: "exact", value: "epic" },
          },
          provenance: { principals: [ADA] },
        }),
      );
      await create(
        store,
        "Task",
        "one",
        issue("One", { parent: { id: "epic" } }),
      );
      await create(
        store,
        "Bug",
        "two",
        issue("Two", { parent: { id: "epic" } }),
      );
      expect(
        await members(store, "epic", [
          "children",
          "dependents",
          "totalChildren",
          "closedChildren",
          "closeable",
          "createdBy",
          "updatedAt",
        ]),
      ).toEqual({
        children: [{ id: "one" }, { id: "two" }],
        dependents: [{ id: "one" }, { id: "two" }],
        totalChildren: 2,
        closedChildren: 0,
        closeable: false,
        createdBy: ADA.id,
        updatedAt: NOW.toISOString(),
      });
    });
  });

  it.each([
    ["from one principal", [ADA], ADA.id],
    [
      "from one principal asserted twice",
      [ADA, { ...ADA, displayName: "A." }],
      ADA.id,
    ],
    [
      "from no pick of two principals",
      [ADA, { id: "urn:people:bob" }],
      undefined,
    ],
    ["only from evidence", [], undefined],
  ])("names the creator %s", async (_name, principals, creator) => {
    await withStore(opened(), async (store) => {
      valueOf(
        await send(store, coreOperation("create"), {
          arguments: {
            type: "Task",
            body: issue("One"),
            requestedId: { kind: "exact", value: "one" },
          },
          ...(principals.length === 0 ? {} : { provenance: { principals } }),
        }),
      );
      valueOf(await merge(store, "one", { title: "Later" }));
      expect(await member(store, "one", "createdBy")).toBe(creator);
    });
  });

  it("follows blocking through dependencies, gates and parents", async () => {
    await withStore(opened(), async (store) => {
      const closed = { closedAt: EARLIER, status: "closed" };
      expect(
        await restore(store, [
          issueRecord(store, "blocker", {}),
          issueRecord(store, "done", closed),
          issueRecord(store, "group", {}, "Epic"),
          issueRecord(store, "group-open", { parent: { id: "group" } }),
          issueRecord(store, "group-done", {
            parent: { id: "group" },
            ...closed,
          }),
          issueRecord(store, "direct", {
            dependencies: [
              on("blocks", "blocker"),
              on("conditional-blocks", "done"),
            ],
          }),
          issueRecord(store, "inherited", { parent: { id: "direct" } }),
          issueRecord(store, "all", {
            dependencies: [on("waits-for", "group")],
          }),
          issueRecord(store, "any", {
            dependencies: [
              on("waits-for", "group", { metadata: { gate: "any-children" } }),
            ],
          }),
          issueRecord(store, "also", {
            dependencies: [
              on("waits-for", "group", {
                metadata: { gate: "any-children", also_blocks: true },
              }),
            ],
          }),
          issueRecord(store, "childless", {
            dependencies: [on("waits-for", "blocker")],
          }),
          issueRecord(store, "soft", {
            dependencies: [on("related", "blocker")],
          }),
        ]),
      ).toEqual([]);
      const names = ["blockedBy", "blockedByCount", "isBlocked", "ready"];
      const blocked = (...ids: ReadonlyArray<string>) => ({
        blockedBy: ids.map((id) => ({ id })),
        blockedByCount: ids.length,
        isBlocked: true,
        ready: false,
      });
      const free = {
        blockedBy: [],
        blockedByCount: 0,
        isBlocked: false,
        ready: true,
      };
      expect(await members(store, "direct", names)).toEqual(blocked("blocker"));
      expect(await members(store, "inherited", names)).toEqual(blocked());
      expect(await members(store, "all", names)).toEqual(blocked("group"));
      expect(await members(store, "any", names)).toEqual(free);
      expect(await members(store, "also", names)).toEqual(blocked("group"));
      expect(await members(store, "childless", names)).toEqual(free);
      expect(await members(store, "soft", names)).toEqual(free);
      expect(await members(store, "blocker", ["blocks", "dependents"])).toEqual(
        {
          blocks: [{ id: "direct" }],
          dependents: [{ id: "direct" }, { id: "childless" }, { id: "soft" }],
        },
      );
    });
  });

  it("withholds deferred work and what sits under it from ready", async () => {
    await withStore(opened(), async (store) => {
      await create(
        store,
        "Task",
        "later",
        issue("Later", { deferUntil: LATER }),
      );
      await create(store, "Task", "due", issue("Due", { deferUntil: EARLIER }));
      await create(
        store,
        "Task",
        "under",
        issue("Under", { parent: { id: "later" } }),
      );
      expect(await member(store, "later", "ready")).toBe(false);
      expect(await member(store, "due", "ready")).toBe(true);
      expect(await member(store, "under", "ready")).toBe(false);
    });
  });

  it("closes a milestone once every issue that targets it is closed", async () => {
    await withStore(opened(), async (store) => {
      const tracks = { dependencies: [on("tracks", "m")] };
      await restore(store, [
        issueRecord(store, "m", {}, "Milestone"),
        issueRecord(store, "a", {
          ...tracks,
          closedAt: EARLIER,
          status: "closed",
        }),
        issueRecord(store, "b", tracks),
      ]);
      expect(await member(store, "m", "closeable")).toBe(false);
      valueOf(await merge(store, "b", { closedAt: LATER, status: "closed" }));
      expect(await member(store, "m", "closeable")).toBe(true);
    });
  });

  it("walks a memory's replacements to the last one", async () => {
    await withStore(opened(), async (store) => {
      await create(store, "Memory", "c", { body: "C" });
      await create(store, "Memory", "b", {
        body: "B",
        supersededBy: { id: "c" },
      });
      await create(store, "Memory", "a", {
        body: "A",
        supersededBy: { id: "b" },
      });
      const names = ["supersedes", "isSuperseded", "current"];
      expect(await members(store, "a", names)).toEqual({
        supersedes: [],
        isSuperseded: true,
        current: { id: "c" },
      });
      expect(await members(store, "c", names)).toEqual({
        supersedes: [{ id: "b" }],
        isSuperseded: false,
        current: { id: "c" },
      });
    });
  });

  it("refuses a write whose own reply could not be computed", async () => {
    await withStore(opened(), async (store) => {
      await create(store, "Memory", "a", { body: "A" });
      await create(store, "Memory", "b", {
        body: "B",
        supersededBy: { id: "a" },
      });
      for (const [successor, code] of [
        ["a", "validation-failed"],
        ["b", "referential-integrity"],
        ["nowhere", "referential-integrity"],
      ])
        expect(
          problemCode(
            await merge(store, "a", { supersededBy: { id: successor } }),
          ),
        ).toBe(code);
      expect(await changedIds(store)).toEqual(["a", "b"]);
      expect(await member(store, "a", "current")).toEqual({ id: "a" });
    });
  });

  it("inverts a constraint's requirements and containment", async () => {
    await withStore(opened(), async (store) => {
      await create(store, "Requirement", "r", { body: "" });
      await create(store, "Policy", "p", {
        body: "",
        requirements: [{ id: "r" }],
      });
      await create(store, "Scenario", "s", {
        body: "",
        subrequirementOf: { id: "r" },
      });
      expect(
        await members(store, "r", ["requiredBy", "subrequirements"]),
      ).toEqual({ requiredBy: [{ id: "p" }], subrequirements: [{ id: "s" }] });
    });
  });

  it("computes a pinned revision from the store as it now stands", async () => {
    await withStore(opened(), async (store) => {
      const first = await create(store, "Task", "t", issue("Before"));
      valueOf(await merge(store, "t", { title: "After" }));
      const before = await changedIds(store);
      const { rev } = first.id;
      await create(store, "Comment", "z", { target: { id: "t" }, body: "1st" });
      await create(store, "Comment", "a", { target: { id: "t" }, body: "2nd" });
      await create(store, "Label", "l", { target: { id: "t" }, name: "infra" });
      const pinned = await show(store, "t", revisionSchema.parse(rev));
      expect(pinned).toMatchObject({
        id: { id: "t", rev },
        body: {
          title: "Before",
          comments: [{ id: "z" }, { id: "a" }],
          labels: [{ id: "l" }],
        },
      });
      // The three annotations are changes of their own, and none of the issue.
      expect(await changedIds(store)).toEqual([...before, "z", "a", "l"]);
      const history = success(
        await store.revisions({ id: idOf("t"), ...fullPage }),
      ).items;
      expect(history).toHaveLength(2);
      expect(
        history.map((item) =>
          isLive(item) ? memberOf(item.body, "comments") : undefined,
        ),
      ).toEqual([
        [{ id: "z" }, { id: "a" }],
        [{ id: "z" }, { id: "a" }],
      ]);
    });
  });

  it("refuses a pinned memory whose replacement is gone, and lists the rest", async () => {
    await withStore(opened(), async (store) => {
      await create(store, "Memory", "new", { body: "new" });
      const old = await create(store, "Memory", "old", {
        body: "old",
        supersededBy: { id: "new" },
      });
      valueOf(
        await core(store, "update", {
          target: { id: "old" },
          body: { kind: "replace", value: { body: "old" } },
        }),
      );
      valueOf(await core(store, "delete", { target: { id: "new" } }));
      const read = await store.get({
        id: idOf("old"),
        revision: revisionSchema.parse(old.id.rev),
      });
      expect(read).toMatchObject({
        ok: false,
        error: { code: "referential-integrity" },
      });
      expect(await member(store, "old", "current")).toEqual({ id: "old" });
    });
  });

  it("lists, filters, sorts, counts and selects by a computed property", async () => {
    await withStore(opened(), async (store) => {
      await create(store, "Epic", "epic", issue("Epic"));
      await create(
        store,
        "Task",
        "child",
        issue("Child", { parent: { id: "epic" } }),
      );
      await create(
        store,
        "Task",
        "later",
        issue("Later", { deferUntil: LATER }),
      );
      const listed = (await everyResource(store)).filter(({ id }) =>
        ["epic", "child"].includes(id.id),
      );
      expect(
        listed.map(({ id, body }) => [id.id, memberOf(body, "children")]),
      ).toEqual([
        ["child", []],
        ["epic", [{ id: "child" }]],
      ]);
      expect(
        idsOf(valueOf(await core(store, "list", { where: [IS_READY] }))),
      ).toEqual(["child", "epic"]);
      expect(
        idsOf(
          valueOf(
            await stdlib(store, "query", {
              where: READY,
              sort: [{ field: ["body", "totalChildren"], direction: "desc" }],
            }),
          ),
        ),
      ).toEqual(["epic", "child"]);
      expect(valueOf(await stdlib(store, "count", { where: READY }))).toEqual(
        2,
      );
      expect(
        valueOf(
          await stdlib(store, "groupCount", {
            by: ["body", "ready"],
            where: {
              kind: "cond",
              condition: { kind: "is-type", type: { type: "Issue" } },
            },
          }),
        ),
      ).toEqual([
        { key: true, count: 2 },
        { key: false, count: 1 },
      ]);
      expect(
        valueOf(
          await stdlib(store, "query", {
            where: READY,
            select: { include: ["/body/children"] },
          }),
        ),
      ).toMatchObject([
        { body: { children: [] } },
        { body: { children: [{ id: "child" }] } },
      ]);
    });
  });

  it("narrows and pages the HTTP List by a computed property", async () => {
    await withStore(opened(), async (store) => {
      await create(store, "Epic", "epic", issue("Epic"));
      await create(
        store,
        "Task",
        "child",
        issue("Child", { parent: { id: "epic" } }),
      );
      await create(
        store,
        "Task",
        "later",
        issue("Later", { deferUntil: LATER }),
      );
      const { send: request } = serve({ store });
      const read = async (path: string): Promise<unknown> =>
        (await request(path, accepting(JSON_TYPE))).json();
      expect(idsOf(await read("-/list?type=Task&body.ready=true"))).toEqual([
        "child",
      ]);
      const pageSchema = z.looseObject({
        items: resourceSchema.array(),
        next: z.string().optional(),
      });
      const first = pageSchema.parse(
        await read("-/list?body.ready=true&bdp-page-size=1&bdp-format=page"),
      );
      const second = pageSchema.parse(
        await read(requireDefined(first.next, "a second page")),
      );
      expect([...first.items, ...second.items]).toMatchObject([
        { id: { id: "child" }, body: { children: [] } },
        { id: { id: "epic" }, body: { children: [{ id: "child" }] } },
      ]);
    });
  });

  it("adds no edge to the graph for a computed inverse", async () => {
    await withStore(opened(), async (store) => {
      await create(store, "Epic", "epic", issue("Epic"));
      await create(
        store,
        "Task",
        "child",
        issue("Child", { parent: { id: "epic" } }),
      );
      const reached = async (root: string) =>
        z
          .looseObject({ edges: z.array(z.unknown()) })
          .parse(
            valueOf(
              await stdlib(store, "graph", { roots: [{ id: root }], depth: 1 }),
            ),
          ).edges;
      expect(await reached("child")).toHaveLength(1);
      expect(await reached("epic")).toEqual([]);
    });
  });

  it("guards a write with the computed state its transaction sees", async () => {
    await withStore(opened(), async (store) => {
      await create(store, "Task", "t", issue("T"));
      const guarded = (status: string) =>
        core(store, "update", {
          target: { id: "t" },
          body: { kind: "merge", value: { status } },
          precondition: [IS_READY],
        });
      const updated = resourceOf(await guarded("active"));
      expect(updated).toMatchObject({ body: { ready: false } });
      expect(problemCode(await guarded("open"))).toBe("precondition-failed");
    });
  });

  it("neither stores, exports nor accepts a computed value", async () => {
    await withStore(opened(), async (store) => {
      const created = await create(store, "Task", "t", issue("T"));
      expect(created.body).toMatchObject({ ready: true, children: [] });
      const [record] = await exported(store, true);
      const { body } = resourceSchema
        .refine(isLive)
        .parse(requireDefined(record, "an export"));
      expect(Object.keys(metadataSchema.parse(body)).toSorted()).toEqual([
        "dependencies",
        "priority",
        "status",
        "title",
      ]);
      expect(
        problemCode(
          await core(store, "create", {
            type: "Task",
            body: issue("U", { ready: true }),
          }),
        ),
      ).toBe("validation-failed");
      expect(problemCode(await merge(store, "t", { ready: true }))).toBe(
        "validation-failed",
      );
      expect(
        await restore(store, [issueRecord(store, "u", { ready: true })]),
      ).toHaveLength(1);
    });
  });

  it("refuses a computed value in history below the head", async () => {
    await withStore(opened(), async (source) => {
      await create(source, "Task", "t", issue("Before"));
      valueOf(await merge(source, "t", { title: "After" }));
      const [first, second] = (await exported(source, true)).map((record) =>
        requireDefined(isLive(record) ? record : undefined, "a live record"),
      );
      const records = [
        resourceSchema.parse({
          ...first,
          body: { ...metadataSchema.parse(first?.body), ready: true },
        }),
        requireDefined(second, "the head"),
      ];
      await withStore(opened(), async (target) => {
        const { conflicts } = success(
          await target.import({
            mode: "history",
            conflict: "fail",
            dryRun: false,
            records,
          }),
        );
        expect(JSON.stringify(conflicts)).toContain("body/ready is computed");
        expect(await exported(target, true)).toEqual([]);
      });
    });
  });
});
