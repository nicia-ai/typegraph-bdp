import { describe, expect, it } from "vitest";

import { type Resource, resourceSchema } from "../../src/contracts.ts";
import { CLAIM_LEASE_MS } from "../../src/domain/issue-lifecycle.ts";
import { requireDefined } from "../../src/result.ts";
import type { ExportRequest, ImportRequest } from "../../src/store.ts";
import { exported, idOf, send } from "./core-calls.ts";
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

// What a current-state backup of the built-in packages carries to another
// store, and what it leaves behind.

const importing = (
  { store }: Scope,
  records: ReadonlyArray<Resource>,
  options: Partial<Pick<ImportRequest, "conflict" | "dryRun">> = {},
) =>
  store.import({
    mode: "current",
    conflict: "fail",
    dryRun: false,
    records,
    ...options,
  });

const LEASE = ["leaseExpiresAt", "heartbeatAt", "leaseGrantedNode"] as const;

describe.each(storageEngines)("restoring current state in $name", (engine) => {
  it("keeps an assignment but never the lease that came with it", async () => {
    await withScope(engine, (source) =>
      withScope(engine, async (target) => {
        await source.create("Task", "t", issue("T"));
        await source.value("issue/claimIssue", { issue: ref("t") }, ADA);
        const records = await exported(source.store, false);
        const restore = async (
          options: Partial<Pick<ImportRequest, "conflict" | "dryRun">> = {},
        ) => success(await importing(target, records, options));
        for (const dryRun of [true, false])
          expect(await restore({ dryRun })).toMatchObject({ created: 1 });
        const restored = await target.body("t");
        expect(restored).toMatchObject({
          assignee: ADA,
          status: "in_progress",
        });
        for (const name of LEASE) expect(restored).not.toHaveProperty(name);
        expect(await restore()).toMatchObject({ imported: 1, unchanged: 1 });

        // The file names Ada, which takes nothing from whoever holds it now.
        const act = (member: string, actor: string, rest: object = {}) =>
          target.value(`issue/${member}`, { issue: ref("t"), ...rest }, actor);
        await act("releaseIssue", BOB, { ifAssignee: ADA });
        await act("claimIssue", BOB);
        expect(await restore({ conflict: "replace" })).toMatchObject({
          imported: 0,
          conflicts: [{ ordinal: 1 }],
        });
        expect(await target.body("t")).toMatchObject({ assignee: BOB });
        target.advance(CLAIM_LEASE_MS);
        expect(await restore({ conflict: "replace" })).toMatchObject({
          updated: 1,
        });
        expect(await target.body("t")).toMatchObject({ assignee: ADA });
      }),
    );
  });

  it("keeps comments in the order they were added, edited or not", async () => {
    await withScope(engine, (source) =>
      withScope(engine, async (target) => {
        await source.create("Task", "t", issue("T"));
        const added: string[] = [];
        for (const body of ["one", "two", "three"])
          added.push(
            requireDefined(
              idsIn([
                await source.value(
                  "annotation/addComment",
                  { target: ref("t"), body },
                  ADA,
                ),
              ])[0],
              "A comment",
            ),
          );
        const [first = ""] = added;
        await source.merge(first, { body: "edited" }, ADA);
        const records = await exported(source.store, false);
        const listed = async ({ value }: Scope) =>
          idsIn(await value("annotation/listComments", { ref: ref("t") }));
        success(await importing(target, records));
        expect(await listed(target)).toEqual(added);
        expect(await target.body(first)).toMatchObject({ author: ADA });

        await source.merge(first, { body: "edited again" }, ADA);
        const again = await exported(source.store, false);
        success(await importing(target, again, { conflict: "replace" }));
        expect(await listed(target)).toEqual(added);

        // A segment boundary changes neither the records nor their order.
        const segments: Resource[] = [];
        let after: ExportRequest["after"];
        do {
          const segment = success(
            await source.store.export({
              mode: "current",
              limit: 1,
              ...(after === undefined ? {} : { after }),
            }),
          );
          for await (const batch of segment.records) segments.push(...batch);
          const closing = segment.closing();
          after = "next" in closing ? closing.next : undefined;
        } while (after !== undefined);
        expect(segments).toStrictEqual(again);
      }),
    );
  });

  it("refuses a file that holds one identity twice, whatever the policy", async () => {
    await withScope(engine, async (scope) => {
      const note = (id: string): Resource =>
        resourceSchema.parse({ id: { id }, type: "my/note", body: {} });
      for (const conflict of ["fail", "skip", "replace"] as const)
        for (const dryRun of [true, false]) {
          const report = await importing(
            scope,
            [note("a"), note("b"), note("a")],
            { conflict, dryRun },
          );
          expect(report).toMatchObject({
            ok: false,
            error: {
              code: "invalid-parameter",
              detail: "Records 1 and 3 hold the same identity",
            },
          });
        }
      expect(await exported(scope.store, false)).toEqual([]);
    });
  });

  it("takes records that refer to later ones and to each other", async () => {
    await withScope(engine, (source) =>
      withScope(engine, async (target) => {
        await source.create("Task", "parent", issue("P"));
        await source.create(
          "Task",
          "child",
          issue("C", { parent: ref("parent") }),
        );
        await source.create("Task", "peer", issue("Q"));
        await source.value("issue/addDependency", {
          source: ref("child"),
          target: ref("peer"),
          type: "relates-to",
        });
        const records = (await exported(source.store, false)).toReversed();
        expect(success(await importing(target, records))).toMatchObject({
          created: 3,
          conflicts: [],
        });
      }),
    );
  });

  it("refuses a reopen reason the caller's metadata contradicts", async () => {
    await withScope(engine, async ({ store, create, value, body }) => {
      await create("Task", "t", issue("T"));
      await value("issue/closeIssue", { issue: ref("t") });
      const reopen = async (recorded: string) =>
        success(
          await send(store, idOf("sys/packages/issue/reopenIssue"), {
            arguments: { issue: ref("t"), reason: "regressed" },
            provenance: {
              message: "build 8",
              metadata: { build: 8, "issue.reopenReason": recorded },
            },
          }),
        ).outcome;
      expect(await reopen("other")).toMatchObject({
        kind: "fault",
        problem: { code: "invalid-parameter" },
      });
      expect(await body("t")).toMatchObject({ status: "closed" });
      expect(await reopen("regressed")).toMatchObject({
        value: {
          provenance: {
            message: "build 8",
            metadata: { build: 8, "issue.reopenReason": "regressed" },
          },
        },
      });
    });
  });
});
