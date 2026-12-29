import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  isLive,
  LIMITS,
  metadataSchema,
  resourceSchema,
  revisionSchema,
} from "../../src/contracts.ts";
import { memberOf, toJsonObject } from "../../src/domain/json.ts";
import { requireDefined } from "../../src/result.ts";
import { core, exported, idOf, problemCode, resourceOf } from "./core-calls.ts";
import {
  ADA,
  BOB,
  idsIn,
  issue,
  ref,
  type Scope,
  withScope,
} from "./package-calls.ts";
import { storageEngines, success } from "./storage-engines.ts";

const ANY_STRING: unknown = expect.any(String);
const affectedBy = (reply: unknown) =>
  idsIn(z.looseObject({ affected: z.unknown() }).parse(reply).affected);

const one = (value: unknown): string =>
  requireDefined(idsIn([value])[0], "One resource");
const labelNames = async ({ value }: Scope, id: string) =>
  resourceSchema
    .array()
    .parse(
      await value("core/list", {
        where: [
          { kind: "is-type", type: { type: "Label" } },
          {
            kind: "compare",
            field: ["body", "target", "id"],
            op: "eq",
            value: id,
          },
        ],
      }),
    )
    .map(({ body }) => body);

describe.each(storageEngines)("annotation operations in $name", (engine) => {
  it("appends comments attributed to their actor and lists them in order", async () => {
    await withScope(engine, async (scope) => {
      const { value, refusal, create, changed } = scope;
      await create("Task", "t", issue("T"));
      await create("Memory", "m", { body: "" });
      await changed();
      const add = (target: string, body: string) =>
        value("annotation/addComment", { target: ref(target), body }, ADA);
      const first = one(await add("t", "same"));
      const other = one(await add("m", "elsewhere"));
      const second = one(await add("t", "same"));
      expect(await scope.body(first)).toMatchObject({
        author: ADA,
        body: "same",
      });
      expect(await changed()).toEqual([first, other, second]);
      expect(await scope.merge(first, { body: "edited" }, BOB)).toMatchObject({
        kind: "success",
        value: { body: { author: ADA } },
      });
      expect(
        idsIn(await value("annotation/listComments", { ref: ref("t") })),
      ).toEqual([first, second]);
      expect(idsIn(await value("annotation/listComments"))).toEqual([
        first,
        other,
        second,
      ]);
      const refused = (args: object, actor?: string) =>
        refusal("annotation/addComment", { body: "x", ...args }, actor);
      expect(await refused({ target: ref("t"), author: BOB }, ADA)).toBe(
        "forbidden",
      );
      expect(await refused({ target: ref("gone") })).toBe("resource-not-found");
      expect(
        problemCode(
          await core(scope.store, "create", {
            type: "Comment",
            body: { target: ref("t"), body: "x", author: BOB },
          }),
        ),
      ).toBe("validation-failed");
      const { id } = await create("Task", "pinned", issue("P"));
      expect(await refused({ target: id })).toBe("invalid-parameter");
    });
  });

  it("applies each label once and gives back the application already there", async () => {
    await withScope(engine, async (scope) => {
      const { value, create, changed } = scope;
      await create("Task", "a", issue("A"));
      await create("Task", "b", issue("B"));
      const add = (refs: string[], labels: string[]) =>
        value("annotation/addLabels", { refs: refs.map(ref), labels });
      const [kept] = idsIn(await add(["a"], ["x"]));
      await changed();
      const all = idsIn(await add(["a", "b", "a"], ["x", "y", "x"]));
      expect(all).toHaveLength(4);
      expect(all[0]).toBe(kept);
      expect(await changed()).toEqual(all.slice(1));
      expect(idsIn(await add(["a", "b"], ["x", "y"]))).toEqual(all);
      expect(await changed()).toEqual([]);
      // One target that cannot be labelled refuses the whole selection.
      expect(
        await scope.refusal("annotation/addLabels", {
          refs: [ref("a"), ref("gone")],
          labels: ["new"],
        }),
      ).toBe("resource-not-found");
      expect(await changed()).toEqual([]);
      // A plain create of the same key conflicts instead.
      expect(
        problemCode(
          await core(scope.store, "create", {
            type: "Label",
            body: { target: ref("a"), name: "x" },
          }),
        ),
      ).toBe("referential-integrity");
      expect(
        await scope.merge(requireDefined(all[1], "y on a"), { name: "x" }),
      ).toMatchObject({ kind: "fault" });
    });
  });

  it("gives two concurrent adds of a label one application", async () => {
    await withScope(engine, async ({ value, create }) => {
      await create("Task", "t", issue("T"));
      const [first, second] = await Promise.all(
        [1, 2].map(() =>
          value("annotation/addLabels", { refs: [ref("t")], labels: ["x"] }),
        ),
      );
      expect(idsIn(first)).toHaveLength(1);
      expect(idsIn(second)).toEqual(idsIn(first));
    });
  });

  it("refuses a file that repeats a label or splits a thread", async () => {
    await withScope(engine, async (source) => {
      await source.create("Task", "a", issue("A"));
      await source.create("Task", "b", issue("B"));
      await source.create("Label", "l", { target: ref("a"), name: "x" });
      await source.create("Comment", "c", { target: ref("a"), body: "" });
      await source.create("Comment", "r", {
        target: ref("a"),
        body: "",
        inReplyTo: ref("c"),
      });
      const records = await exported(source.store, false);
      const altered = async (
        id: string,
        copy: string | undefined,
        body: object,
      ) => {
        const conflicts: unknown[] = [];
        await withScope(engine, async ({ store }) => {
          const report = success(
            await store.import({
              mode: "current",
              conflict: "fail",
              dryRun: false,
              records: records.flatMap((record) =>
                record.id.id === id && isLive(record) ?
                  [
                    ...(copy === undefined ? [] : [record]),
                    resourceSchema.parse({
                      ...record,
                      id: { id: copy ?? id },
                      body: toJsonObject({
                        ...metadataSchema.parse(record.body),
                        ...body,
                      }),
                    }),
                  ]
                : [record],
              ),
            }),
          );
          conflicts.push(...report.conflicts);
        });
        return conflicts;
      };
      expect(await altered("l", undefined, {})).toEqual([]);
      expect(await altered("l", "l2", {})).toHaveLength(1);
      expect(await altered("l", "l2", { name: "y" })).toEqual([]);
      expect(await altered("r", undefined, { target: ref("b") })).toHaveLength(
        1,
      );
      expect(await source.merge("r", { target: ref("b") })).toMatchObject({
        problem: { code: "validation-failed" },
      });
      // Its parent can go alone, and the reply stays.
      await source.value("core/delete", { target: ref("c") });
      expect(await source.body("r")).toMatchObject({ inReplyTo: ref("c") });
    });
  });

  it("removes labels by exact name or literal prefix from the named targets", async () => {
    await withScope(engine, async (scope) => {
      const { value, refusal, create } = scope;
      for (const id of ["a", "b"]) await create("Task", id, issue(id));
      await value("annotation/addLabels", {
        refs: [ref("a"), ref("b")],
        labels: ["pool:x", "pool:y", "POOL:z", "a pool:"],
      });
      const remove = (args: object) =>
        value("annotation/removeLabels", { ...args });
      const names = async (id: string) =>
        (await labelNames(scope, id))
          .map((body) => z.string().parse(memberOf(body, "name")))
          .toSorted();
      expect(
        idsIn(await remove({ refs: [ref("a")], labels: ["pool:x", "absent"] })),
      ).toHaveLength(1);
      expect(
        idsIn(await remove({ refs: [ref("a")], labels: ["pool:x"] })),
      ).toEqual([]);
      expect(await names("b")).toHaveLength(4);
      expect(
        idsIn(
          await value("annotation/removeLabelsByPrefix", {
            refs: [ref("a"), ref("b")],
            prefix: "pool:",
          }),
        ),
      ).toHaveLength(3);
      expect(await names("a")).toEqual(["POOL:z", "a pool:"]);
      expect(await names("b")).toEqual(["POOL:z", "a pool:"]);
      for (const args of [
        { refs: [ref("a")], labels: ["x"], prefix: "p" },
        { refs: [ref("a")], labels: [], prefix: "" },
        { refs: [], labels: [], prefix: "p" },
      ])
        expect(await refusal("annotation/removeLabels", args)).toBe(
          "invalid-parameter",
        );
      expect(
        await refusal("annotation/removeLabelsByPrefix", {
          refs: [],
          prefix: "p",
        }),
      ).toBe("invalid-parameter");
    });
  });

  it("renames a label across issues, merging into a destination left as it is", async () => {
    await withScope(engine, async (scope) => {
      const { value, refusal, create, changed } = scope;
      for (const id of ["a", "b", "c"]) await create("Task", id, issue(id));
      await create("Memory", "m", { body: "" });
      const add = async (id: string, labels: string[]) =>
        idsIn(await value("annotation/addLabels", { refs: [ref(id)], labels }));
      const [old] = await add("a", ["urgent"]);
      const [, kept] = await add("b", ["urgent", "critical"]);
      await add("c", ["critical"]);
      await add("m", ["urgent"]);
      await value("issue/closeIssue", { issue: ref("a") });
      await changed();
      const rename = { oldLabel: " urgent ", newLabel: "critical" };
      expect(
        await value("annotation/renameLabel", { ...rename, dryRun: true }),
      ).toEqual({
        renamed: 2,
        merged: 1,
        issues: [
          { issue: ref("a"), title: "a" },
          { issue: ref("b"), title: "b" },
        ],
      });
      expect(await changed()).toEqual([]);
      expect(await value("annotation/renameLabel", rename)).toEqual({
        renamed: 2,
        merged: 1,
      });
      // The two sources retire and one fresh destination appears.
      const ids = await changed();
      expect(ids).toHaveLength(3);
      expect(ids).toContain(old);
      expect(ids).not.toContain(kept);
      expect(await labelNames(scope, "a")).toMatchObject([
        { name: "critical" },
      ]);
      expect(await labelNames(scope, "b")).toMatchObject([
        { name: "critical" },
      ]);
      expect(await labelNames(scope, "m")).toMatchObject([{ name: "urgent" }]);
      expect(await value("annotation/renameLabel", rename)).toEqual({
        renamed: 0,
        merged: 0,
      });
      for (const args of [
        { oldLabel: " ", newLabel: "x" },
        { oldLabel: "x", newLabel: "x " },
        { oldLabel: "x", newLabel: "provides:y" },
      ])
        expect(await refusal("annotation/renameLabel", args)).toBe(
          "invalid-parameter",
        );
    });
  });

  it("propagates a label to direct children only", async () => {
    await withScope(engine, async (scope) => {
      const { value, refusal, create } = scope;
      await create("Epic", "p", issue("P"));
      await create("Task", "one", issue("1", { parent: ref("p") }));
      await create("Task", "two", issue("2", { parent: ref("p") }));
      await create("Task", "deep", issue("3", { parent: ref("one") }));
      const [existing] = idsIn(
        await value("annotation/addLabels", {
          refs: [ref("one")],
          labels: ["x"],
        }),
      );
      const applied = idsIn(
        await value("annotation/propagateLabel", {
          parent: ref("p"),
          label: " x ",
        }),
      );
      expect(applied).toHaveLength(2);
      expect(applied).toContain(existing);
      expect(await labelNames(scope, "deep")).toEqual([]);
      expect(await labelNames(scope, "p")).toEqual([]);
      expect(
        await value("annotation/propagateLabel", {
          parent: ref("two"),
          label: "x",
        }),
      ).toEqual([]);
      await create("Memory", "m", { body: "" });
      expect(
        await refusal("annotation/propagateLabel", {
          parent: ref("m"),
          label: "x",
        }),
      ).toBe("invalid-parameter");
    });
  });

  it("retires annotations with their target, once the caller agrees", async () => {
    await withScope(engine, async (scope) => {
      const { value, refusal, create, changed } = scope;
      await create("Task", "t", issue("T"));
      await create("Task", "other", issue("O"));
      await create("Label", "l", { target: ref("t"), name: "x" });
      await create("Comment", "c", { target: ref("t"), body: "" });
      // An annotation of an annotation goes with it too.
      await create("Comment", "cc", { target: ref("c"), body: "" });
      await create("Comment", "kept", { target: ref("other"), body: "" });
      await changed();
      expect(
        await value("core/delete", { target: ref("t"), dryRun: true }),
      ).toEqual({
        affected: ["t", "l", "c", "cc"].map(ref),
        affectedToken: ANY_STRING,
        cascadeRequired: true,
        dryRun: true,
      });
      expect(await refusal("core/delete", { target: ref("t") })).toBe(
        "referential-integrity",
      );
      expect(await changed()).toEqual([]);
      const committed = await value("core/delete", {
        target: ref("t"),
        cascade: true,
      });
      expect(affectedBy(committed)).toEqual(["t", "l", "c", "cc"]);
      // What was retired is named by its tombstone's own revision.
      expect(committed).toMatchObject({
        affected: await Promise.all(
          ["t", "l", "c", "cc"].map(async (id) => (await scope.latest(id)).id),
        ),
      });
      expect(await changed()).toEqual(["t", "l", "c", "cc"]);
      expect(isLive(await scope.latest("cc"))).toBe(false);
      await scope.body("kept");
      // One that retires alone needs no consent, and leaves its target.
      expect(await value("core/delete", { target: ref("kept") })).toMatchObject(
        { cascadeRequired: false },
      );
      await scope.body("other");
    });
  });

  it("refuses to cascade past a link another resource still holds", async () => {
    await withScope(engine, async ({ create, refusal }) => {
      await create("Task", "t", issue("T"));
      await create("Task", "child", issue("C", { parent: ref("t") }));
      await create("Label", "l", { target: ref("t"), name: "x" });
      for (const args of [{ dryRun: true }, { cascade: true }])
        expect(
          await refusal("core/delete", { target: ref("t"), ...args }),
        ).toBe("referential-integrity");
    });
  });

  it("refuses a whole result past the installed maximum", async () => {
    await withScope(engine, async (scope) => {
      const { refusal, create, store } = scope;
      await create("Task", "t", issue("T"));
      const comment = await create("Comment", "first", {
        target: ref("t"),
        body: "",
      });
      const report = success(
        await store.import({
          mode: "current",
          conflict: "fail",
          dryRun: false,
          records: Array.from({ length: LIMITS.resultMaximum }, (_, index) =>
            resourceSchema.parse({
              id: { id: `c${index}` },
              type: comment.type,
              authority: comment.authority,
              body: { ...metadataSchema.parse(comment.body) },
            }),
          ),
        }),
      );
      expect(report.conflicts).toEqual([]);
      expect(await refusal("annotation/listComments")).toBe("limit-exceeded");
      const every = { where: { kind: "all", of: [] } };
      expect(await refusal("stdlib/query", every)).toBe("limit-exceeded");
      // Core List has no ceiling but the one a caller asks for.
      const whole = LIMITS.resultMaximum + 2;
      for (const args of [{}, { limit: 0 }])
        expect(await scope.value("core/list", args)).toHaveLength(whole);
      for (const args of [{ dryRun: true }, { cascade: true }])
        expect(
          await refusal("core/delete", { target: ref("t"), ...args }),
        ).toBe("limit-exceeded");
      await scope.body("t");
    });
  });

  it("allocates a new application after one is retired", async () => {
    await withScope(engine, async ({ value, create, store }) => {
      await create("Task", "t", issue("T"));
      const args = { refs: [ref("t")], labels: ["x"] };
      const [first = ""] = idsIn(await value("annotation/addLabels", args));
      const created = resourceOf(
        await core(store, "update", {
          target: ref(first),
          metadata: { kind: "merge", value: { note: 1 } },
        }),
      );
      await value("annotation/removeLabels", args);
      const [second] = idsIn(await value("annotation/addLabels", args));
      expect(second).not.toBe(first);
      const { rev } = created.id;
      const pinned = success(
        await store.get({
          id: idOf(first),
          revision: revisionSchema.parse(rev),
        }),
      );
      expect(pinned).toMatchObject({ body: { name: "x" } });
    });
  });
});
