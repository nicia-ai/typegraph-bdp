import { describe, expect, it } from "vitest";

import type { TypeGraphStore } from "../../src/adapters/typegraph.ts";
import { type Resource, resourceSchema } from "../../src/contracts.ts";
import {
  core,
  exported,
  idOf,
  problemCode,
  valueOf,
  wholeLog,
} from "./core-calls.ts";
import { trackerPackage } from "./host-package.ts";
import {
  everyResource,
  storageEngines,
  success,
  withStore,
} from "./storage-engines.ts";

// Restoring a backup. The reopening and replay of history is traced in
// resource-lifecycle-conformance.ts; here are the records an import refuses
// and what the rest of the file does then.

const note = (id: string, body: object = {}): Resource =>
  resourceSchema.parse({ id: { id }, type: "my/note", body });

type Policy = "fail" | "skip" | "replace";
const load = async (
  store: TypeGraphStore,
  records: ReadonlyArray<Resource>,
  options: Readonly<{
    mode?: "current" | "history";
    conflict?: Policy;
    dryRun?: boolean;
  }> = {},
) =>
  success(
    await store.import({
      mode: "current",
      conflict: "fail",
      dryRun: false,
      records,
      ...options,
    }),
  );

describe.each(storageEngines)("importing into $name", (engine) => {
  const opened = () => engine.open({ packages: [trackerPackage()] });

  it("round-trips the whole history, deletions and revivals included", async () => {
    await withStore(opened(), (source) =>
      withStore(opened(), async (target) => {
        const write = async (
          member: "create" | "update" | "delete",
          args: object,
        ) => valueOf(await core(source, member, { ...args }));
        await write("create", {
          type: "Saga",
          body: { title: "e" },
          requestedId: { kind: "exact", value: "e" },
        });
        await write("create", {
          type: "Ticket",
          body: {
            title: "t",
            epic: { id: "e" },
            blocks: [{ target: { id: "e" } }],
          },
          requestedId: { kind: "exact", value: "t" },
        });
        await write("delete", { target: { id: "t" } });
        await write("update", {
          target: { id: "t" },
          upsert: true,
          type: "my/note",
          body: { kind: "replace", value: { again: true } },
        });
        const records = await exported(source, true);
        expect(records).toHaveLength(4);
        expect(await load(target, records, { mode: "history" })).toStrictEqual({
          imported: 4,
          skipped: 0,
          conflicts: [],
          // A revival is another revision of the same identity.
          identities: new Set(records.map(({ id }) => id.id)).size,
          revisions: 4,
        });
        expect(await exported(target, true)).toStrictEqual(records);
        const kinds = (await wholeLog(target)).map(({ kind }) => kind);
        expect(kinds).toStrictEqual([
          "created",
          "created",
          "deleted",
          "created",
        ]);
        // A second import finds everything in place and commits nothing.
        await load(target, records, { mode: "history" });
        expect(await wholeLog(target)).toHaveLength(kinds.length);
      }),
    );
  });

  it("reports what current state would do without doing it, then does it", async () => {
    await withStore(opened(), async (store) => {
      await load(store, [note("same", { n: 1 }), note("other", { n: 1 })]);
      const records = [
        note("same", { n: 1 }),
        note("other", { n: 2 }),
        note("new"),
      ];
      const expected = {
        imported: 3,
        skipped: 0,
        // What a replacement overwrites is still reported.
        conflicts: [
          {
            ordinal: 2,
            id: { id: "other" },
            reason: "The identity holds different state here",
          },
        ],
        created: 1,
        updated: 1,
        unchanged: 1,
      };
      const before = await exported(store, true);
      expect(
        await load(store, records, { conflict: "replace", dryRun: true }),
      ).toStrictEqual(expected);
      expect(await exported(store, true)).toStrictEqual(before);
      expect(await load(store, records, { conflict: "replace" })).toStrictEqual(
        expected,
      );
      const other = success(await store.get({ id: idOf("other") }));
      expect(other).toMatchObject({
        body: { n: 2 },
        provenance: { inception: "import" },
      });
    });
  });

  it("revives a retired identity as an import, once, at its first creation time", async () => {
    await withStore(opened(), async (store) => {
      const { createdAt } = resourceSchema.parse(
        valueOf(
          await core(store, "create", {
            type: "my/note",
            body: { n: 1 },
            requestedId: { kind: "exact", value: "gone" },
          }),
        ),
      );
      valueOf(await core(store, "delete", { target: { id: "gone" } }));
      await load(store, [note("gone", { n: 2 })], { conflict: "replace" });
      const revived = success(await store.get({ id: idOf("gone") }));
      expect(revived).toMatchObject({
        body: { n: 2 },
        createdAt,
        provenance: { inception: "import" },
      });
      const { provenance } = revived;
      // The importer is not known to have created anything.
      expect(provenance?.creation).toBeUndefined();
      const kinds = (await wholeLog(store)).map(({ kind }) => kind);
      expect(kinds.filter((kind) => !kind.startsWith("call-"))).toStrictEqual([
        "created",
        "deleted",
        "created",
      ]);
    });
  });

  it("commits nothing under `fail`, and everything else under `skip`", async () => {
    await withStore(opened(), async (store) => {
      await load(store, [note("taken", { n: 1 }), note("gone")]);
      valueOf(await core(store, "delete", { target: { id: "gone" } }));
      const records = [
        note("first"),
        note("taken", { n: 2 }),
        note("gone"),
        note("sys/x"),
        resourceSchema.parse({
          id: { id: "foreign" },
          type: "Thing",
          authority: "urn:other",
          body: {},
        }),
        note("last"),
      ];
      const failed = await load(store, records);
      expect(failed).toMatchObject({ imported: 0, created: 0 });
      expect(failed.conflicts.map(({ ordinal }) => ordinal)).toStrictEqual([2]);
      expect(await store.get({ id: idOf("first") })).toMatchObject({
        ok: false,
      });
      const skipped = await load(store, records, { conflict: "skip" });
      expect(skipped).toMatchObject({ imported: 2, skipped: 4, created: 2 });
      expect(
        skipped.conflicts.map(({ ordinal, id }) => [ordinal, id?.id]),
      ).toStrictEqual([
        [2, "taken"],
        [3, "gone"],
        [4, "sys/x"],
        [5, "foreign"],
      ]);
    });
  });

  it("skips a record whose links a skipped record leaves dangling", async () => {
    await withStore(opened(), async (store) => {
      await load(store, [note("e")]);
      const typed = (type: string, id: string, body: object): Resource =>
        resourceSchema.parse({
          id: { id },
          type,
          authority: trackerPackage().distribution.authority,
          body: { title: id, ...body },
        });
      const report = await load(
        store,
        [
          typed("Saga", "e", {}),
          typed("Ticket", "t", { state: "open", epic: { id: "e" } }),
          typed("Saga", "kept", {}),
        ],
        { conflict: "skip" },
      );
      expect(report.conflicts.map(({ ordinal }) => ordinal)).toStrictEqual([
        1, 2,
      ]);
      expect(report).toMatchObject({ imported: 1, skipped: 2 });
    });
  });

  it("refuses a history file whose commits or heads are inconsistent", async () => {
    await withStore(opened(), async (store) => {
      const record = (
        id: string,
        rev: string,
        transaction: string,
        current = true,
      ): Resource =>
        resourceSchema.parse({
          id: { id, rev },
          type: "my/note",
          body: {},
          transaction,
          current,
        });
      for (const records of [
        [note("a")],
        [record("a", "1", "x"), record("b", "1", "y"), record("c", "1", "x")],
        [record("a", "1", "x"), record("a", "2", "y")],
        [record("a", "1", "x", false)],
      ])
        expect(
          await store.import({
            mode: "history",
            conflict: "fail",
            dryRun: false,
            records,
          }),
        ).toMatchObject({ ok: false, error: { code: "malformed-request" } });
      // Two records of one commit leave together.
      const report = await load(
        store,
        [
          record("sys/x", "1", "x"),
          record("b", "1", "x"),
          record("c", "1", "y"),
        ],
        { mode: "history", conflict: "skip" },
      );
      expect(report).toMatchObject({ imported: 1, skipped: 2 });
      expect((await everyResource(store)).map(({ id }) => id.id)).toStrictEqual(
        ["c"],
      );
      expect(
        problemCode(await core(store, "delete", { target: { id: "b" } })),
      ).toBe("resource-not-found");
    });
  });
});
