import { describe, expect, it } from "vitest";

import { exported, idOf } from "./core-calls.ts";
import { idsIn, issue, ref, type Scope, withScope } from "./package-calls.ts";
import { storageEngines, success } from "./storage-engines.ts";

const memories = async ({ create }: Scope, ...ids: string[]) => {
  for (const id of ids) await create("Memory", id, { body: id, title: id });
};
const policies = async ({ create }: Scope, ...ids: string[]) => {
  for (const id of ids) await create("Policy", id, { body: "" });
};
const listed = async ({ value }: Scope, member: string, args: object) =>
  idsIn(await value(`memory/${member}`, { ...args }));

describe.each(storageEngines)("memory operations in $name", (engine) => {
  it("replaces a memory once, and never in a circle", async () => {
    await withScope(engine, async (scope) => {
      const { value, refusal, changed, body } = scope;
      await memories(scope, "a", "b", "c", "x");
      await scope.create("Task", "t", issue("T"));
      await changed();
      const supersede = (old: string, next: string) => ({
        old: ref(old),
        new: ref(next),
      });
      expect(
        await value("memory/supersedeMemory", supersede("a", "b")),
      ).toMatchObject({
        id: { id: "a" },
        body: { supersededBy: ref("b"), current: ref("b") },
      });
      await value("memory/supersedeMemory", supersede("b", "c"));
      await value("memory/supersedeMemory", supersede("x", "c"));
      expect(await changed()).toEqual(["a", "b", "x"]);
      for (const [old, next, error] of [
        ["a", "b", "existing-successor"],
        ["a", "c", "existing-successor"],
        ["c", "a", "would-cycle"],
        ["c", "c", "would-cycle"],
        ["c", "t", "ineligible-endpoint"],
        ["t", "c", "ineligible-endpoint"],
        ["c", "nowhere", "resource-not-found"],
      ] as const)
        expect(
          await refusal("memory/supersedeMemory", supersede(old, next)),
        ).toBe(error);
      expect(await changed()).toEqual([]);
      expect(await body("a")).toMatchObject({ current: ref("c") });
      expect(
        await listed(scope, "getSuccessorChain", { root: ref("a") }),
      ).toEqual(["b", "c"]);
      expect(
        await listed(scope, "getSuccessorChain", { root: ref("a"), depth: 1 }),
      ).toEqual(["b"]);
      expect(
        await listed(scope, "getSuccessorChain", { root: ref("a"), depth: 0 }),
      ).toEqual([]);
      expect(
        await refusal("memory/getSuccessorChain", {
          root: ref("a"),
          depth: -1,
        }),
      ).toBe("invalid-parameter");
      expect(await listed(scope, "listSupersedes", { root: ref("c") })).toEqual(
        ["b", "x"],
      );
    });
  });

  it("keeps a reference in the one memory that owns it", async () => {
    await withScope(engine, async (scope) => {
      const { value, refusal, changed, body, merge, create } = scope;
      await memories(scope, "a", "b");
      await create("Task", "t", issue("T"));
      await create("Task", "u", issue("U"));
      await changed();
      const link = (source: string, referent: string) =>
        value("memory/createReference", {
          source: ref(source),
          referent: ref(referent),
        });
      await link("a", "b");
      await link("a", "t");
      await link("t", "b");
      expect(await changed()).toEqual(["a", "a", "b"]);
      await link("t", "b");
      expect(await changed()).toEqual([]);
      expect(await body("a")).toMatchObject({
        references: [ref("b"), ref("t")],
      });
      expect(await body("b")).toMatchObject({ externalSources: [ref("t")] });
      expect(await listed(scope, "listReferences", { root: ref("a") })).toEqual(
        ["b", "t"],
      );
      expect(await listed(scope, "listReferences", { root: ref("t") })).toEqual(
        ["b"],
      );
      expect(
        (
          await listed(scope, "listReferencedBy", { root: ref("b") })
        ).toSorted(),
      ).toEqual(["a", "t"]);
      const refused = (source: object, referent: object) =>
        refusal("memory/createReference", { source, referent });
      expect(await refused(ref("a"), ref("a"))).toBe("self-link");
      expect(await refused(ref("t"), ref("u"))).toBe("ineligible-endpoints");
      expect(await refused(ref("a"), { id: "b", rev: "old" })).toBe(
        "revision-mismatch",
      );
      expect(
        await refused(ref("a"), { scope: "https://else.example/", id: "b" }),
      ).toBe("invalid-parameter");
      // A plain edit follows the same ownership.
      for (const [edit, code] of [
        [{ externalSources: [ref("t"), ref("a")] }, "validation-failed"],
        [{ references: [ref("b")] }, "validation-failed"],
        [{ references: [ref("nowhere")] }, "referential-integrity"],
        [{ references: [{ id: "a", rev: "1" }] }, "validation-failed"],
      ] as const)
        expect(await merge("b", edit)).toMatchObject({ problem: { code } });
      expect(await changed()).toEqual([]);
    });
  });

  it("lets a citation outlive what it cites, and restores it", async () => {
    await withScope(engine, async (scope) => {
      const { value, merge, body } = scope;
      await memories(scope, "a", "b");
      await scope.create("Task", "t", issue("T"));
      for (const referent of ["t", "b"])
        await value("memory/createReference", {
          source: ref("a"),
          referent: ref(referent),
        });
      await value("core/delete", { target: ref("t") });
      expect(await listed(scope, "listReferences", { root: ref("a") })).toEqual(
        ["b"],
      );
      expect(await merge("a", { title: "again" })).toMatchObject({
        kind: "success",
      });
      expect(await body("a")).toMatchObject({
        references: [ref("t"), ref("b")],
      });
      const records = await exported(scope.store, false);
      await withScope(engine, async ({ store }) => {
        const report = success(
          await store.import({
            history: false,
            conflict: "fail",
            dryRun: false,
            records,
          }),
        );
        expect(report.conflicts).toEqual([]);
      });
    });
  });

  it("walks requirements and containment as separate graphs", async () => {
    await withScope(engine, async (scope) => {
      const { value, refusal, changed } = scope;
      await policies(scope, "a", "b", "c", "d");
      await memories(scope, "m");
      await changed();
      const requires = (dependent: string, dependency: string) => ({
        dependent: ref(dependent),
        dependency: ref(dependency),
      });
      const nest = (parent: string, child: string) => ({
        parent: ref(parent),
        child: ref(child),
      });
      await value("memory/createRequires", requires("a", "b"));
      await value("memory/createRequires", requires("b", "a"));
      await value("memory/createRequires", requires("a", "b"));
      await value("memory/createSubrequirement", nest("b", "c"));
      await value("memory/createSubrequirement", nest("c", "d"));
      expect(await changed()).toEqual(["a", "b", "c", "d"]);
      for (const [operation, args, error] of [
        ["createRequires", requires("a", "a"), "self-link"],
        ["createRequires", requires("a", "m"), "ineligible-endpoints"],
        ["createSubrequirement", nest("b", "c"), "existing-parent"],
        ["createSubrequirement", nest("d", "b"), "would-cycle"],
        ["createSubrequirement", nest("b", "b"), "would-cycle"],
        ["createSubrequirement", nest("m", "a"), "ineligible-endpoints"],
      ] as const)
        expect(await refusal(`memory/${operation}`, args)).toBe(error);
      const from = (member: string, root: string, rest = {}) =>
        listed(scope, member, { root: ref(root), ...rest });
      expect(await from("listRequirements", "a")).toEqual(["b", "c", "d"]);
      expect(await from("listRequirements", "a", { depth: 2 })).toEqual([
        "b",
        "c",
      ]);
      expect(await from("listRequiredBy", "b")).toEqual(["a"]);
      expect(await from("listRequiredBy", "c")).toEqual(["b"]);
      expect(await from("getSubrequirements", "b")).toEqual(["c", "d"]);
      expect(await from("getSubrequirements", "a")).toEqual([]);
      expect(await from("getParent", "d")).toEqual(["c"]);
      expect(await from("getParent", "a")).toEqual([]);
      expect(await refusal("memory/getParent", { root: ref("m") })).toBe(
        "invalid-parameter",
      );
      expect(await changed()).toEqual([]);
    });
  });

  it("starts from a subject's own obligations and follows what they require", async () => {
    await withScope(engine, async (scope) => {
      const { value, refusal, create } = scope;
      await memories(scope, "s");
      await policies(scope, "a", "b", "c");
      await create("Task", "t", issue("T"));
      await value("memory/createSubrequirement", {
        parent: ref("a"),
        child: ref("b"),
      });
      const govern = (subject: string, constraint: string) => ({
        subject: ref(subject),
        constraint: ref(constraint),
      });
      const constraints = (subject: string) =>
        listed(scope, "listConstraints", { subject: ref(subject) });
      expect(await constraints("a")).toEqual([]);
      await value("memory/createSubjectTo", govern("a", "c"));
      expect(await constraints("a")).toEqual(["c"]);
      await value("memory/createSubjectTo", govern("s", "a"));
      expect(await constraints("s")).toEqual(["a", "b"]);
      expect(await constraints("t")).toEqual([]);
      expect(
        await listed(scope, "listSubjects", { constraint: ref("a") }),
      ).toEqual(["s"]);
      for (const [subject, constraint, error] of [
        ["s", "t", "ineligible-target"],
        ["a", "a", "self-link"],
        ["t", "a", "ownership-unsupported"],
      ] as const)
        expect(
          await refusal("memory/createSubjectTo", govern(subject, constraint)),
        ).toBe(error);
    });
  });

  it("remembers, recalls, searches and forgets by key", async () => {
    await withScope(engine, async (scope) => {
      const { value, refusal, changed, merge, store, create } = scope;
      expect(await value("memory/remember", { title: "One" })).toEqual({
        title: "One",
        body: "",
      });
      expect(
        await value("memory/remember", {
          title: "Two",
          key: ref("two"),
          body: "Zebra crossing",
        }),
      ).toEqual({ title: "Two", body: "Zebra crossing" });
      await merge("two", { status: "draft" });
      const view = { title: "Second", status: "draft", body: "Zebra crossing" };
      expect(
        await value("memory/remember", { title: "Second", key: ref("two") }),
      ).toEqual(view);
      expect(await value("memory/recall", { key: ref("two") })).toEqual(view);
      expect(await value("memory/memories", { searchText: "zebra" })).toEqual([
        { ref: ref("two"), title: "Second", status: "draft" },
      ]);
      expect(await value("memory/memories")).toHaveLength(2);
      // A key keeps the type it has, and names nothing but a memory.
      await create("Policy", "p", { body: "" });
      await value("memory/remember", { title: "P", key: ref("p") });
      expect(success(await store.get({ id: idOf("p") }))).toMatchObject({
        type: "Policy",
      });
      await create("Task", "t", issue("T"));
      for (const member of ["recall", "forget"])
        expect(await refusal(`memory/${member}`, { key: ref("t") })).toBe(
          "invalid-parameter",
        );
      await changed();
      const rev = await value("memory/forget", { key: ref("two") });
      expect(await scope.latest("two")).toMatchObject({
        id: { id: "two", rev },
        retired: true,
      });
      expect(await value("memory/forget", { key: ref("two") })).toBe(rev);
      expect(await changed()).toEqual(["two"]);
      expect(await refusal("memory/recall", { key: ref("two") })).toBe(
        "resource-erased",
      );
      expect(
        await value("memory/remember", { title: "Back", key: ref("two") }),
      ).toEqual({ title: "Back", body: "" });
    });
  });
});
