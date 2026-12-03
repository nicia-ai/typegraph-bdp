import { spawnSync } from "node:child_process";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { createPgliteStore } from "../../src/adapters/typegraph/pglite.ts";
import {
  filterSchema,
  type JsonValue,
  LIMITS,
  resourceIdSchema,
  resourceSchema,
} from "../../src/contracts.ts";
import { compareCodePoints } from "../../src/domain/compare.ts";
import { AppError } from "../../src/errors.ts";
import { requireDefined, type Result } from "../../src/result.ts";
import { storageEngines } from "./storage-engines.ts";

function success<T>(result: Result<T, unknown>): T {
  expect(result.ok).toBe(true);
  if (!result.ok)
    throw new AppError("internal", "Expected a successful result", {
      cause: result.error,
    });
  return result.value;
}

function resource(
  body: JsonValue,
): Readonly<{ type: string; body: NonNullable<JsonValue> }> {
  if (body === null)
    throw new AppError("internal", "A live body cannot be null");
  return { type: "example/note", body };
}

// PostgreSQL round trips make its concurrent-write cases slow on a non-local server.
const STORAGE_TEST_TIMEOUT_MS = 60_000;
const CONCURRENT_OPENS = 4;

describe.each(storageEngines)(
  "TypeGraph $name BDP storage",
  { timeout: STORAGE_TEST_TIMEOUT_MS },
  (engine) => {
    it("pages identities in code unit order across the surrogate range", async () => {
      const store = await engine.open();
      const ids = ["b", "\uE000", "𐀀", "a"].map((id) =>
        resourceIdSchema.parse(id),
      );
      try {
        for (const id of ids)
          success(
            await store.put({
              id,
              resource: resource(id),
              guards: {},
              context: {},
            }),
          );
        const seen: string[] = [];
        let after: string | undefined;
        do {
          const page = success(
            await store.list({
              limit: 1,
              ...(after === undefined ? {} : { after }),
            }),
          );
          seen.push(...page.items.map((item) => item.id.id));
          after = page.cursor;
        } while (after !== undefined);
        expect(seen).toEqual(ids.toSorted(compareCodePoints));
        expect(seen).toEqual(["a", "b", "𐀀", "\uE000"]);
      } finally {
        await store.close();
      }
    });

    it("fills an omitted window to the advertised maximum on each paged read", async () => {
      const store = await engine.open();
      const id = resourceIdSchema.parse("history");
      try {
        await Promise.all(
          Array.from({ length: LIMITS.pageMaximum + 1 }, async (_, index) => {
            const other = resourceIdSchema.parse(
              `item-${String(index).padStart(3, "0")}`,
            );
            success(
              await store.put({
                id: other,
                context: {},
                guards: {},
                resource: resource(index),
              }),
            );
            success(
              await store.put({
                id,
                context: {},
                guards: {},
                resource: resource(index),
              }),
            );
          }),
        );
        const firstList = success(await store.list({}));
        const firstHistory = success(await store.revisions({ id }));
        const firstFeed = success(await store.pull({}));
        for (const page of [firstList, firstHistory, firstFeed]) {
          expect(page.items).toHaveLength(LIMITS.pageMaximum);
          expect(page.head).toBe(false);
        }
        const tail = success(
          await store.revisions({
            id,
            after: requireDefined(
              firstHistory.cursor,
              "History cursor missing",
            ),
          }),
        );
        expect(tail).toMatchObject({ items: [expect.any(Object)], head: true });
        expect(tail.cursor).toBeUndefined();
      } finally {
        await store.close();
      }
    });

    it("retains pinned intrinsic bodies through rollback, configuration changes, and reopen", async () => {
      const directory = await mkdtemp(join(tmpdir(), "bdp-intrinsic-"));
      const path = join(directory, "scope");
      const id = resourceIdSchema.parse("sys/capabilities");
      const channel = resourceSchema.parse({
        id: { id: "sys/changes", rev: "source" },
        type: "channel",
        storageClass: "intrinsic",
        body: { direction: "source" },
      });
      const initial = resourceSchema.parse({
        id: { id, rev: "initial" },
        type: "capabilities",
        storageClass: "intrinsic",
        body: { enabled: true },
      });
      const changed = resourceSchema.parse({
        ...initial,
        id: { id, rev: "changed" },
        body: { enabled: false },
      });
      let failCommit = false;
      try {
        const first = await engine.open({
          location: path,
          beforeCommit: () => {
            if (failCommit)
              throw new AppError(
                "internal",
                "Injected intrinsic configuration fault",
              );
          },
        });
        const saved = await (async () => {
          try {
            const feed = success(await first.pull({}));
            success(
              await first.put({
                id: resourceIdSchema.parse("ordinary"),
                resource: resource({ note: true }),
                guards: {},
                context: {},
              }),
            );
            await first.configureIntrinsics([initial, channel]);
            await first.configureIntrinsics([initial, channel]);
            expect(success(await first.revisions({ id })).items).toEqual([
              initial,
            ]);
            const list = success(await first.list({ limit: 1 }));
            expect(list.items.map((item) => item.id.id)).toEqual(["ordinary"]);
            failCommit = true;
            await expect(
              first.configureIntrinsics([changed]),
            ).rejects.toThrow();
            expect(success(await first.get({ id }))).toEqual(initial);
            expect(
              success(
                await first.get({ id: resourceIdSchema.parse(channel.id.id) }),
              ),
            ).toEqual(channel);
            return {
              feed: requireDefined(feed.cursor, "Feed cursor missing"),
              list: requireDefined(list.cursor, "List cursor missing"),
            };
          } finally {
            await first.close();
          }
        })();
        const reopened = await engine.open({ location: path });
        try {
          await reopened.configureIntrinsics([changed]);
          expect(success(await reopened.get({ id }))).toEqual(changed);
          expect(
            success(await reopened.get({ id, revision: "initial" })),
          ).toEqual(initial);
          expect(
            success(await reopened.list({ after: saved.list })).items,
          ).toEqual([initial, channel]);
          expect(
            await reopened.get({ id: resourceIdSchema.parse(channel.id.id) }),
          ).toEqual({
            ok: false,
            error: { code: "resource-not-found" },
          });
          expect(
            success(
              await reopened.get({
                id: resourceIdSchema.parse(channel.id.id),
                revision: "source",
              }),
            ),
          ).toEqual(channel);
          const where = filterSchema.parse([
            {
              kind: "compare",
              field: ["storageClass"],
              op: "eq",
              value: "intrinsic",
            },
          ]);
          expect(success(await reopened.list({ where })).items).toEqual([
            changed,
          ]);
          const firstHistory = success(
            await reopened.revisions({ id, limit: 1 }),
          );
          await reopened.configureIntrinsics([initial]);
          const resumed = success(
            await reopened.revisions({
              id,
              after: requireDefined(
                firstHistory.cursor,
                "History cursor missing",
              ),
            }),
          );
          expect(resumed).toEqual({ items: [changed], head: true });
          const reactivated = success(await reopened.get({ id }));
          expect(reactivated.body).toEqual(initial.body);
          expect(reactivated.id.rev).not.toBe(initial.id.rev);
          expect(success(await reopened.revisions({ id })).items).toEqual([
            initial,
            changed,
            reactivated,
          ]);
          expect(
            success(await reopened.pull({ after: saved.feed })).items.map(
              (item) => item.ordinal,
            ),
          ).toEqual([1]);
        } finally {
          await reopened.close();
        }
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    });

    it("pins snapshot pages and binds signed cursors to their scope, stream and selection", async () => {
      const store = await engine.open();
      const other = await engine.open();
      try {
        const [a, b, c, d] = ["a", "b", "c", "d"].map((id) =>
          resourceIdSchema.parse(id),
        );
        for (const id of [a, b, c]) {
          await store.put({
            id: requireDefined(id, "ID missing"),
            resource: resource({ status: "ready" }),
            guards: {},
            context: {},
          });
        }
        const where = filterSchema.parse([
          {
            kind: "compare",
            field: ["body", "status"],
            op: "eq",
            value: "ready",
          },
        ]);
        const first = success(await store.list({ where, limit: 1 }));
        const after = requireDefined(first.cursor, "Snapshot cursor missing");
        expect(first.items.map((item) => item.id.id)).toEqual(["a"]);

        await store.put({
          id: requireDefined(b, "ID missing"),
          resource: resource({ status: "changed" }),
          guards: {},
          context: {},
        });
        await store.delete({
          id: requireDefined(c, "ID missing"),
          guards: {},
          context: {},
        });
        await store.put({
          id: requireDefined(d, "ID missing"),
          resource: resource({ status: "ready" }),
          guards: {},
          context: {},
        });

        const last = success(await store.list({ where, after }));
        expect(
          last.items.map((item) => ({ id: item.id.id, body: item.body })),
        ).toEqual([
          { id: "b", body: { status: "ready" } },
          { id: "c", body: { status: "ready" } },
        ]);
        expect(last.head).toBe(true);
        expect(last.cursor).toBeUndefined();
        expect(
          success(await store.list({ where })).items.map((item) => item.id.id),
        ).toEqual(["a", "d"]);
        expect(await store.list({ after })).toMatchObject({
          ok: false,
          error: { code: "invalid-parameter" },
        });
        expect(await other.list({ where, after })).toMatchObject({
          ok: false,
          error: { code: "invalid-parameter" },
        });
        expect(await store.pull({ after })).toMatchObject({
          ok: false,
          error: { code: "invalid-parameter" },
        });
        expect(await store.list({ where, after: `${after}x` })).toMatchObject({
          ok: false,
          error: { code: "invalid-parameter" },
        });
      } finally {
        await store.close();
        await other.close();
      }
    });

    it("resumes a feed and create replay across reopen while retaining every pinned revision", async () => {
      const directory = await mkdtemp(join(tmpdir(), "bdp-replay-"));
      const path = join(directory, "scope");
      try {
        const request = {
          requestedId: {
            kind: "exact",
            value: resourceIdSchema.parse("replay/example"),
          },
          resource: resource({ original: true }),
          context: { idempotencyKey: "retry-this", cause: "first-write" },
        } as const;
        const originalStore = await engine.open({ location: path });
        const saved = await (async () => {
          try {
            return {
              original: success(await originalStore.create(request)),
              after: requireDefined(
                success(await originalStore.pull({})).cursor,
                "Feed cursor missing",
              ),
            };
          } finally {
            await originalStore.close();
          }
        })();

        const store = await engine.open({ location: path });
        try {
          const id = request.requestedId.value;
          const replay = success(
            await store.create({
              ...request,
              resource: resource("ignored replay payload"),
            }),
          );
          expect(replay).toEqual({ value: saved.original.value });
          const removed = success(
            await store.delete({
              id,
              guards: {},
              context: { cause: "retirement" },
            }),
          );
          expect(
            success(await store.delete({ id, guards: {}, context: {} })),
          ).toEqual({ value: removed.value });
          const oldRevision = requireDefined(
            saved.original.value.rev,
            "Original revision missing",
          );
          const tombstone = requireDefined(
            removed.value.rev,
            "Tombstone revision missing",
          );
          expect(await store.get({ id })).toMatchObject({
            ok: false,
            error: { code: "resource-erased" },
          });
          expect(
            success(await store.get({ id, revision: oldRevision })).body,
          ).toEqual({ original: true });
          expect(
            success(await store.get({ id, revision: tombstone })),
          ).toMatchObject({ retired: true, body: null });
          expect(
            success(await store.pull({ after: saved.after })).items,
          ).toMatchObject([
            {
              kind: "deleted",
              ordinal: 2,
              transaction: removed.transaction,
              cause: "retirement",
              subject: { id, rev: tombstone },
              provenance: { previousRevision: oldRevision },
            },
          ]);
          expect(
            success(await store.revisions({ id })).items.map(
              (item) => item.id.rev,
            ),
          ).toEqual([oldRevision, tombstone]);
        } finally {
          await store.close();
        }
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    });

    it.runIf(engine.concurrentStores)(
      "opens several stores at once on fresh storage",
      async () => {
        const directory = await mkdtemp(join(tmpdir(), "bdp-open-"));
        const location = join(directory, "scope");
        const id = resourceIdSchema.parse("opened");
        try {
          const stores = await Promise.all(
            Array.from({ length: CONCURRENT_OPENS }, () =>
              engine.open({ location }),
            ),
          );
          try {
            success(
              await requireDefined(stores[0], "Store missing").put({
                id,
                resource: resource({ opened: true }),
                guards: {},
                context: {},
              }),
            );
            for (const store of stores)
              expect(success(await store.get({ id })).body).toEqual({
                opened: true,
              });
          } finally {
            await Promise.all(stores.map((store) => store.close()));
          }
        } finally {
          await rm(directory, { recursive: true, force: true });
        }
      },
    );

    it.runIf(engine.concurrentStores)(
      "serializes create-if-absent and revision guards across separate connections",
      async () => {
        const directory = await mkdtemp(join(tmpdir(), "bdp-race-"));
        const path = join(directory, "scope");
        try {
          const [first, second] = await Promise.all([
            engine.open({ location: path }),
            engine.open({ location: path }),
          ]);
          const id = resourceIdSchema.parse("shared");
          try {
            const create = {
              id,
              resource: resource({ count: 0 }),
              guards: { expect: { kind: "absent" } },
              context: {},
            } as const;
            const claims = await Promise.all([
              first.put(create),
              second.put(create),
            ]);
            expect(claims.filter((claim) => claim.ok)).toHaveLength(1);
            expect(claims.filter((claim) => !claim.ok)).toEqual([
              { ok: false, error: { code: "identity-taken" } },
            ]);

            const current = {
              kind: "revision",
              revision: requireDefined(
                success(await first.get({ id })).id.rev,
                "Current revision missing",
              ),
            } as const;
            const updates = await Promise.all([
              first.put({
                ...create,
                resource: resource({ count: 1 }),
                guards: { expect: current },
              }),
              second.put({
                ...create,
                resource: resource({ count: 2 }),
                guards: { expect: current },
              }),
            ]);
            expect(updates.filter((update) => update.ok)).toHaveLength(1);
            expect(updates.filter((update) => !update.ok)).toEqual([
              { ok: false, error: { code: "revision-mismatch" } },
            ]);
            expect(
              success(await first.pull({})).items.map((event) => event.ordinal),
            ).toEqual([1, 2]);
          } finally {
            await first.close();
            await second.close();
          }
        } finally {
          await rm(directory, { recursive: true, force: true });
        }
      },
    );

    it("applies RFC 6902 patches transactionally while preserving opaque property names", async () => {
      const store = await engine.open();
      try {
        const id = resourceIdSchema.parse("patch/example");
        await store.put({
          id,
          resource: resource({ list: ["a", "b", "c"], "a/b": 9, "~key": 10 }),
          guards: {},
          context: {},
        });
        const changed = success(
          await store.patch({
            id,
            guards: {},
            context: {},
            patch: [
              { op: "move", from: "/body/list/0", path: "/body/list/2" },
              { op: "add", path: "/body/list/-", value: false },
              { op: "copy", from: "/body/a~1b", path: "/body/__proto__" },
              { op: "remove", path: "/body/~0key" },
              { op: "replace", path: "/body/list/1", value: "new" },
              { op: "test", path: "/body/__proto__", value: 9 },
            ],
          }),
        );
        const positive = success(await store.get({ id }));
        expect(positive.body).toEqual({
          list: ["b", "new", "a", false],
          "a/b": 9,
          ["__proto__"]: 9,
        });
        const refused = await store.patch({
          id,
          guards: {},
          context: {},
          patch: [
            { op: "add", path: "/body/list/-", value: "rolled back" },
            { op: "copy", from: "/id", path: "/body/hidden" },
          ],
        });
        expect(refused).toMatchObject({
          ok: false,
          error: { code: "invalid-parameter" },
        });
        expect(success(await store.get({ id })).id).toEqual(changed.value);
        expect(success(await store.pull({})).items).toHaveLength(2);
      } finally {
        await store.close();
      }
    });
  },
);

describe("PGlite data directory", () => {
  it("admits one store at a time and reclaims a lock left by a dead process", async () => {
    const directory = await mkdtemp(join(tmpdir(), "bdp-pglite-"));
    const dataDir = join(directory, "scope");
    const lock = `${dataDir}.lock`;
    const id = resourceIdSchema.parse("kept");
    try {
      const first = await createPgliteStore({ dataDir });
      try {
        await expect(createPgliteStore({ dataDir })).rejects.toThrow(
          `is open in process ${process.pid}`,
        );
        success(
          await first.put({
            id,
            resource: resource({ kept: true }),
            guards: {},
            context: {},
          }),
        );
      } finally {
        await first.close();
      }
      await expect(access(lock)).rejects.toThrow();

      const exited = spawnSync(process.execPath, ["-e", ""]);
      await writeFile(lock, String(exited.pid));
      const reopened = await createPgliteStore({ dataDir });
      try {
        expect(success(await reopened.get({ id })).body).toEqual({
          kept: true,
        });
      } finally {
        await reopened.close();
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
