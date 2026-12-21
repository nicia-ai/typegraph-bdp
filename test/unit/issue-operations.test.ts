import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  isLive,
  type LiveResource,
  resourceSchema,
} from "../../src/contracts.ts";
import { CLAIM_LEASE_MS } from "../../src/domain/issue-lifecycle.ts";
import { schedulingCycles } from "../../src/packages/issue/cycles.ts";
import { requireDefined } from "../../src/result.ts";
import { idOf } from "./core-calls.ts";
import {
  idsIn,
  issue,
  type Members,
  ref,
  type Scope,
  START,
  withScope,
} from "./package-calls.ts";
import { storageEngines, success } from "./storage-engines.ts";

const at = (offset: number): string => new Date(START + offset).toISOString();
const tasks = async ({ create }: Scope, ...ids: string[]) => {
  for (const id of ids) await create("Task", id, issue(id));
};
const add = (
  { value }: Scope,
  source: string,
  target: string,
  rest: Members = {},
) =>
  value("issue/addDependency", {
    source: ref(source),
    target: ref(target),
    ...rest,
  });
const LEASE = ["leaseExpiresAt", "heartbeatAt"] as const;

describe.each(storageEngines)("issue operations in $name", (engine) => {
  it("claims, renews, releases and expires a lease", async () => {
    await withScope(engine, async (scope) => {
      const { value, refusal, body, advance } = scope;
      await tasks(scope, "t");
      const act = (member: string, actor?: string, rest: Members = {}) =>
        refusal(`issue/${member}`, { issue: ref("t"), ...rest }, actor);
      expect(await act("claimIssue")).toBe("invalid-parameter");
      expect(await act("heartbeatIssue", "ada")).toEqual({
        kind: "not-claimed",
      });
      expect(await act("releaseIssue", "ada")).toEqual({ kind: "not-claimed" });
      expect(
        await value("issue/claimIssue", { issue: ref("t") }, "ada"),
      ).toMatchObject({
        body: {
          assignee: "ada",
          status: "in_progress",
          startedAt: at(0),
          heartbeatAt: at(0),
          leaseExpiresAt: at(CLAIM_LEASE_MS),
        },
      });
      expect(await act("claimIssue", "bob")).toEqual({
        kind: "already-claimed",
      });
      expect(await act("heartbeatIssue", "bob")).toEqual({ kind: "not-owner" });
      for (const rest of [{}, { ifAssignee: "ada" }, { ifAssignee: "bob" }])
        expect(await act("releaseIssue", "bob", rest)).toEqual({
          kind: "not-owner",
        });
      advance(1000);
      await value("issue/heartbeatIssue", { issue: ref("t") }, "ada");
      expect(await body("t")).toMatchObject({
        startedAt: at(0),
        leaseExpiresAt: at(1000 + CLAIM_LEASE_MS),
      });
      advance(CLAIM_LEASE_MS);
      expect(await act("heartbeatIssue", "ada")).toEqual({
        kind: "lease-expired",
      });
      // An expired claim protects nothing.
      await value("issue/claimIssue", { issue: ref("t") }, "bob");
      const freed = z
        .looseObject({ body: z.looseObject({}) })
        .parse(await value("issue/releaseIssue", { issue: ref("t") }, "bob"));
      expect(freed.body).toMatchObject({ status: "open", startedAt: at(0) });
      for (const name of ["assignee", ...LEASE])
        expect(freed.body).not.toHaveProperty(name);
    });
  });

  it("claims the most urgent unassigned ready issue", async () => {
    await withScope(engine, async (scope) => {
      const { value, refusal, create } = scope;
      await create("Task", "low", issue("L", { priority: 3 }));
      await create("Task", "first", issue("1", { priority: 1 }));
      await create("Bug", "second", issue("2", { priority: 1 }));
      await create(
        "Task",
        "taken",
        issue("T", { priority: 0, assignee: "bob" }),
      );
      const next = (args: Members = {}) =>
        value("issue/claimNextIssue", args, "ada");
      expect(idsIn(await value("issue/listReadyWork"))).toEqual([
        "taken",
        "first",
        "second",
        "low",
      ]);
      expect(idsIn([await next({ type: "Bug" })])).toEqual(["second"]);
      expect(idsIn([await next()])).toEqual(["first"]);
      expect(idsIn([await next()])).toEqual(["low"]);
      expect(await value("issue/countReadyWork")).toBe(1);
      expect(await refusal("issue/claimNextIssue", {}, "ada")).toEqual({
        kind: "none-ready",
      });
      expect(
        await refusal("issue/claimNextIssue", { type: "Nope" }, "ada"),
      ).toBe("invalid-parameter");
    });
  });

  it("closes only what is free to close, whichever way it is asked", async () => {
    await withScope(engine, async (scope) => {
      const { value, refusal, create, merge, body } = scope;
      await tasks(scope, "blocked", "blocker", "parent", "held");
      await create("Task", "child", issue("C", { parent: ref("parent") }));
      await create("Task", "under", issue("U", { parent: ref("blocked") }));
      await create("Task", "waiting", issue("W"));
      for (const id of ["blocked", "waiting"]) await add(scope, id, "blocker");
      await value("issue/claimIssue", { issue: ref("held") }, "ada");
      const close = (id: string, actor?: string) =>
        refusal("issue/closeIssue", { issue: ref(id) }, actor);
      expect(await close("held", "bob")).toEqual({ kind: "not-assignee" });
      expect(await close("blocked")).toEqual({
        kind: "direct-blockers",
        blockers: [ref("blocker")],
      });
      expect(await close("parent")).toEqual({
        kind: "not-closable",
        openChildren: 1,
      });
      for (const edit of [{ status: "closed" }, { closedAt: at(5) }]) {
        expect(await merge("held", edit, "bob")).toMatchObject({
          problem: { code: "forbidden" },
        });
        for (const id of ["waiting", "parent"])
          expect(await merge(id, edit)).toMatchObject({
            problem: { code: "validation-failed" },
          });
      }
      // Blocked only through its parent, it can still close.
      expect(await body("under")).toMatchObject({ isBlocked: true });
      expect(await merge("under", { status: "closed" })).toMatchObject({
        value: { body: { closedAt: at(0) } },
      });
      await value(
        "issue/closeIssue",
        { issue: ref("held"), closeReason: "done" },
        "ada",
      );
      const held = await body("held");
      expect(held).toMatchObject({
        status: "closed",
        closedAt: at(0),
        closeReason: "done",
      });
      for (const name of LEASE) expect(held).not.toHaveProperty(name);
      expect(await close("held")).toEqual({ kind: "already-closed" });
      expect(
        await refusal("issue/claimIssue", { issue: ref("held") }, "ada"),
      ).toEqual({ kind: "closed" });
      expect(
        await value("issue/closeIssue", { issue: ref("blocked"), force: true }),
      ).toMatchObject({ body: { status: "closed" } });
    });
  });

  it("stamps the service's own time on a close, and clears it on reopening", async () => {
    await withScope(engine, async (scope) => {
      const { value, refusal, merge, body, create, store, advance } = scope;
      await create("Task", "born", issue("B", { status: "closed" }));
      expect(await body("born")).toMatchObject({ closedAt: at(0) });
      await tasks(scope, "t", "u");
      for (const id of ["t", "u"]) {
        await value("issue/claimIssue", { issue: ref(id) }, "ada");
        advance(1000);
      }
      await merge("t", { closedAt: "2020-01-01T00:00:00Z" }, "ada");
      expect(await body("t")).toMatchObject({
        status: "closed",
        closedAt: at(2000),
        assignee: "ada",
      });
      await value("issue/closeIssue", { issue: ref("u") }, "ada");
      // Still done, it cannot lose the time it closed.
      expect(
        await scope.outcome("core/update", {
          target: ref("u"),
          body: { kind: "replace", value: issue("u", { status: "closed" }) },
        }),
      ).toMatchObject({ problem: { code: "validation-failed" } });
      expect(await merge("t", { closedAt: null })).toMatchObject({
        problem: { code: "validation-failed" },
      });
      const reopened = resourceSchema.parse(
        await value("issue/reopenIssue", { issue: ref("t"), reason: "wrong" }),
      );
      expect(reopened.provenance).toMatchObject({
        metadata: { "bdp.issue.reopenReason": "wrong" },
      });
      await merge("u", { status: "open" });
      for (const id of ["t", "u"]) {
        const state = await body(id);
        expect(state).toMatchObject({ status: "open", ready: true });
        for (const name of ["closedAt", "assignee", "closeReason", ...LEASE])
          expect(state).not.toHaveProperty(name);
      }
      expect(await refusal("issue/reopenIssue", { issue: ref("t") })).toEqual({
        kind: "not-closed",
      });
      // A file may keep the time an issue closed, but not leave it out.
      const task = success(await store.get({ id: idOf("born") }));
      const imported = async (id: string, state: Members) =>
        success(
          await store.import({
            history: false,
            conflict: "fail",
            dryRun: false,
            records: [
              resourceSchema.parse({
                id: { id },
                type: task.type,
                authority: task.authority,
                body: issue(id, { dependencies: [], ...state }),
              }),
            ],
          }),
        ).conflicts;
      const old = "2020-01-01T00:00:00Z";
      expect(
        await imported("old", { status: "closed", closedAt: old }),
      ).toEqual([]);
      expect(await body("old")).toMatchObject({ closedAt: old });
      expect(await imported("bad", { status: "closed" })).toHaveLength(1);
    });
  });

  it("starts the workflow for a bead that becomes an issue", async () => {
    await withScope(engine, async (scope) => {
      const { create, outcome, body } = scope;
      for (const [id, state] of [
        ["m", {}],
        ["done", { status: "closed" }],
      ] as const) {
        await create("Memory", id, { body: "" });
        expect(
          await outcome("core/update", {
            target: ref(id),
            type: "Task",
            body: { kind: "replace", value: issue(id, state) },
          }),
        ).toMatchObject({ kind: "success" });
      }
      expect(await body("m")).toMatchObject({ dependencies: [], ready: true });
      expect(await body("done")).toMatchObject({ closedAt: at(0) });
    });
  });

  it("keeps another actor's claim through generic edits and deferral", async () => {
    await withScope(engine, async (scope) => {
      const { value, refusal, merge, body } = scope;
      await tasks(scope, "t", "later", "never");
      await value("issue/claimIssue", { issue: ref("t") }, "ada");
      for (const edit of [
        { assignee: "bob" },
        { assignee: null },
        { deferUntil: at(9000) },
        { status: "deferred" },
      ])
        expect(await merge("t", edit, "bob")).toMatchObject({
          problem: { code: "forbidden" },
        });
      expect(
        await refusal("issue/deferIssue", { issue: ref("t") }, "bob"),
      ).toBe("forbidden");
      expect(await merge("t", { status: "review" }, "bob")).toMatchObject({
        value: {
          body: { assignee: "ada", leaseExpiresAt: at(CLAIM_LEASE_MS) },
        },
      });
      await merge("t", { deferUntil: at(9000) }, "ada");
      const deferred = await body("t");
      for (const name of ["assignee", ...LEASE])
        expect(deferred).not.toHaveProperty(name);

      await value("issue/claimIssue", { issue: ref("later") }, "ada");
      await value(
        "issue/deferIssue",
        { issue: ref("later"), until: at(5000) },
        "ada",
      );
      await value("issue/deferIssue", { issue: ref("never") });
      expect(await body("later")).toMatchObject({
        status: "open",
        ready: false,
      });
      expect(await body("never")).toMatchObject({
        status: "deferred",
        ready: false,
      });
      scope.advance(5001);
      expect(await body("later")).toMatchObject({ ready: true });
      expect(await body("never")).toMatchObject({ ready: false });
      await value("issue/closeIssue", { issue: ref("later") });
      expect(await refusal("issue/deferIssue", { issue: ref("later") })).toBe(
        "validation-failed",
      );
    });
  });

  it("reclaims expired leases that match a filter", async () => {
    await withScope(engine, async (scope) => {
      const { value, create, advance, body } = scope;
      await tasks(scope, "a", "live");
      await create("Bug", "b", issue("B"));
      for (const id of ["a", "b"])
        await value("issue/claimIssue", { issue: ref(id) }, "ada");
      advance(CLAIM_LEASE_MS);
      await value("issue/claimIssue", { issue: ref("live") }, "ada");
      expect(
        idsIn(
          await value("issue/reclaimIssues", {
            where: [{ kind: "is-type", type: { type: "Bug" } }],
          }),
        ),
      ).toEqual(["b"]);
      expect(idsIn(await value("issue/reclaimIssues"))).toEqual(["a"]);
      expect(await body("live")).toMatchObject({ assignee: "ada" });
      expect(await body("a")).toMatchObject({ status: "open" });
    });
  });

  it("stores one dependency per pair in the issue that depends", async () => {
    await withScope(engine, async (scope) => {
      const { refusal, changed, body, create } = scope;
      await tasks(scope, "a", "b", "c", "p", "q");
      await create("Memory", "m", { body: "" });
      await changed();
      await add(scope, "a", "b", { metadata: { k: 1 } });
      await add(scope, "a", "b", { threadId: "th" });
      expect(await changed()).toEqual(["a", "a"]);
      await add(scope, "a", "b", { threadId: "th", metadata: { k: 1 } });
      expect(await changed()).toEqual([]);
      expect(await body("a")).toMatchObject({
        dependencies: [
          {
            kind: "blocks",
            target: ref("b"),
            threadId: "th",
            metadata: { k: 1 },
            createdAt: at(0),
          },
        ],
      });
      await add(scope, "a", "p", { type: "parent-child" });
      expect(await body("a")).toMatchObject({ parent: ref("p") });
      expect(await body("p")).toMatchObject({ children: [ref("a")] });
      const refused = (source: string, target: string, rest: Members = {}) =>
        refusal("issue/addDependency", {
          source: ref(source),
          target: ref(target),
          ...rest,
        });
      expect(await refused("a", "a")).toEqual({ kind: "self-link" });
      expect(await refused("a", "b", { type: "related" })).toEqual({
        kind: "already-exists",
        existingType: "Blocks",
        requestedType: "Related",
      });
      expect(await refused("a", "p")).toMatchObject({
        kind: "already-exists",
        existingType: "ParentChild",
      });
      expect(await refused("a", "q", { type: "parent-child" })).toEqual({
        kind: "existing-parent",
      });
      expect(await refused("b", "a")).toEqual({
        kind: "would-cycle",
        source: ref("b"),
        blocker: ref("a"),
        blockerIsAncestor: false,
      });
      // A parent is an arc of the same graph.
      expect(
        await refused("p", "a", { type: "conditional-blocks" }),
      ).toMatchObject({ kind: "would-cycle" });
      expect(await refused("a", "m")).toBe("invalid-parameter");
      expect(await refused("c", "b", { type: "work" })).toBe(
        "invalid-parameter",
      );
      const { id: pinned } = await scope.latest("b");
      for (const target of [pinned, { scope: "https://else.test/", id: "b" }])
        expect(
          await refusal("issue/addDependency", { source: ref("c"), target }),
        ).toBe("invalid-parameter");
      expect(await refused("a", "gone")).toBe("resource-not-found");
      expect(
        await refused("c", "b", {
          type: "waits-for",
          metadata: { gate: "most-children" },
        }),
      ).toBe("validation-failed");
      expect(
        await refused("c", "p", { type: "parent-child", threadId: "x" }),
      ).toBe("invalid-parameter");
      expect(
        await refusal("issue/addDependency", {
          source: { id: "c", rev: "stale" },
          target: ref("b"),
        }),
      ).toBe("revision-mismatch");
      expect(await scope.merge("a", { dependencies: [] })).toMatchObject({
        problem: { code: "validation-failed" },
      });
      expect(await changed()).toEqual(["a"]);
      // Neither may an ordinary edit of the parent close a circle.
      const looped = JSON.stringify(
        await scope.merge("b", { parent: ref("a") }),
      );
      expect(looped).toContain("cannot form a cycle");
      // A soft link may point back.
      await add(scope, "b", "a", { type: "related" });
      expect(await changed()).toEqual(["b"]);
    });
  });

  it("lets only one of two opposite adds commit", async () => {
    await withScope(engine, async (scope) => {
      await tasks(scope, "a", "b");
      const settled = await Promise.all(
        [
          { source: ref("a"), target: ref("b") },
          { source: ref("b"), target: ref("a") },
        ].map((args) => scope.outcome("issue/addDependency", args)),
      );
      expect(settled.map(({ kind }) => kind).toSorted()).toEqual([
        "failure",
        "success",
      ]);
    });
  });

  it("changes both ends of relates-to, or neither", async () => {
    await withScope(engine, async (scope) => {
      const { value, refusal, changed, body } = scope;
      await tasks(scope, "a", "b", "c");
      await add(scope, "c", "a", { type: "tracks" });
      await changed();
      const mutual = { type: "relates-to" };
      const reply = await add(scope, "a", "b", mutual);
      expect(reply).toMatchObject({ id: { id: "a" } });
      expect(resourceSchema.parse(reply).body).toMatchObject({
        dependents: [ref("b"), ref("c")],
      });
      expect(await changed()).toEqual(["a", "b"]);
      expect(
        await refusal("issue/addDependency", {
          source: ref("a"),
          target: ref("c"),
          ...mutual,
        }),
      ).toMatchObject({ kind: "already-exists", existingType: "Tracks" });
      expect(await changed()).toEqual([]);
      const pair = { source: ref("b"), target: ref("a") };
      await value("issue/removeDependency", pair);
      expect(await changed()).toEqual(["b", "a"]);
      for (const id of ["a", "b"])
        expect(await body(id)).toMatchObject({ dependencies: [] });
      expect(await refusal("issue/removeDependency", pair)).toBe(
        "resource-not-found",
      );
    });
  });

  it("removes a parent by its endpoints, and keeps a target that is linked", async () => {
    await withScope(engine, async (scope) => {
      const { value, refusal, body } = scope;
      await tasks(scope, "a", "b", "p");
      await add(scope, "a", "p", { type: "parent-child" });
      await add(scope, "a", "b", { type: "related" });
      for (const id of ["b", "p"])
        for (const dryRun of [true, false])
          expect(
            await refusal("core/delete", { target: ref(id), dryRun }),
          ).toBe("referential-integrity");
      await value("issue/removeDependency", {
        source: ref("a"),
        target: ref("p"),
      });
      expect(await body("a")).not.toHaveProperty("parent");
      expect(await body("a")).toMatchObject({
        dependencies: [{ target: ref("b") }],
      });
      await value("core/delete", { target: ref("p") });
    });
  });

  it("reads dependencies, related issues, trees and direct blockers", async () => {
    await withScope(engine, async (scope) => {
      const { value, refusal, store } = scope;
      await tasks(scope, "a", "b", "c", "d");
      await add(scope, "a", "b");
      await add(scope, "a", "c", { type: "parent-child" });
      await add(scope, "b", "d", { type: "related" });
      await add(scope, "c", "d");
      const { rev } = success(await store.get({ id: idOf("a") })).id;
      const entries = await value("issue/listDependencies", {
        source: ref("a"),
      });
      expect(entries).toHaveLength(2);
      expect(entries).toEqual(
        expect.arrayContaining([
          {
            source: { id: "a", rev },
            dependency: { kind: "parent-child", target: ref("c") },
          },
          {
            source: { id: "a", rev },
            dependency: {
              kind: "blocks",
              target: ref("b"),
              createdAt: at(0),
            },
          },
        ]),
      );
      const count = (args: Members) =>
        value("issue/countDependencyEdges", args);
      expect(await count({})).toBe(4);
      expect(await count({ type: "blocks" })).toBe(2);
      expect(await count({ source: ref("a"), type: "parent-child" })).toBe(1);
      expect(
        idsIn(
          await value("issue/listRelatedIssues", {
            source: ref("a"),
            type: "blocks",
          }),
        ),
      ).toEqual(["b"]);
      const tree = async (args: Members) =>
        idsIn(
          await value("issue/getDependencyTree", { root: ref("a"), ...args }),
        );
      const whole = await tree({});
      expect([whole[0], whole[3]]).toEqual(["a", "d"]);
      expect(whole.toSorted()).toEqual(["a", "b", "c", "d"]);
      expect((await tree({ maxDepth: 1 })).toSorted()).toEqual(["a", "b", "c"]);
      expect(await tree({ maxDepth: 0 })).toEqual(["a"]);
      expect(
        await refusal("issue/getDependencyTree", {
          root: ref("a"),
          maxDepth: -1,
        }),
      ).toBe("invalid-parameter");
      expect(await value("issue/listDependencyCycles")).toEqual([]);
      expect(await value("issue/listBlockingDependencies")).toMatchObject([
        { source: { id: "a" }, dependency: { target: ref("b") } },
        { source: { id: "c" }, dependency: { target: ref("d") } },
      ]);
      await value("issue/closeIssue", { issue: ref("b") });
      expect(
        await value("issue/listBlockingDependencies", { issue: ref("a") }),
      ).toEqual([]);
    });
  });

  it("lists ready and blocked work, and summarizes both", async () => {
    await withScope(engine, async (scope) => {
      const { value, create } = scope;
      await tasks(scope, "a", "b");
      await create("Bug", "bug", issue("B", { assignee: "ada" }));
      await create("Task", "under", issue("U", { parent: ref("a") }));
      await add(scope, "a", "b");
      const ready = async (args: Members = {}) =>
        idsIn(await value("issue/listReadyWork", args));
      expect(await ready()).toEqual(["b", "bug"]);
      expect(await ready({ limit: 1 })).toEqual(["b"]);
      expect(await ready({ type: "Issue", excludeType: "Bug" })).toEqual(["b"]);
      expect(await ready({ assignee: "ada" })).toEqual(["bug"]);
      expect(await value("issue/countReadyWork", { type: "Bug" })).toBe(1);
      expect(idsIn(await value("issue/listBlockedIssues"))).toEqual([
        "a",
        "under",
      ]);
      expect(
        await value("issue/getContext", { assignee: "ada" }),
      ).toMatchObject({
        body: { assignee: "ada", assigned: [ref("bug")], ready: [ref("b")] },
      });
      expect(await value("issue/getStats")).toMatchObject({
        body: {
          total: 4,
          open: 4,
          closed: 0,
          ready: 2,
          blocked: 2,
          byType: { Bug: 1, Task: 3 },
          byAssignee: { ada: 1 },
        },
      });
    });
  });
});

describe("cycles of a scheduling graph", () => {
  const node = (id: string): LiveResource => {
    const resource = resourceSchema.parse({ id: { id }, type: "x", body: {} });
    return requireDefined(isLive(resource) ? resource : undefined, id);
  };
  it("reports one shortest cycle for each group that holds one", () => {
    const arcs: Readonly<Record<string, ReadonlyArray<string>>> = {
      a: ["b"],
      b: ["c", "a"],
      c: ["a"],
      d: ["a", "e"],
      e: ["f"],
      f: ["e"],
      g: ["g"],
      h: [],
    };
    const nodes = new Map(Object.keys(arcs).map((id) => [id, node(id)]));
    const cycles = schedulingCycles([...nodes.values()], ({ id }) =>
      (arcs[id.id] ?? []).map((next) => requireDefined(nodes.get(next), next)),
    );
    expect(cycles.map(idsIn)).toEqual([["a", "b"], ["e", "f"], ["g"]]);
  });
});
