import { createLocalSqliteStore } from "@nicia-ai/typegraph/sqlite/local";
import { describe, expect, it } from "vitest";

import {
  createTypeGraphStore,
  singleWriterTransactions,
} from "../../src/adapters/typegraph.ts";
import {
  filterSchema,
  type JsonValue,
  LIMITS,
  type PageCursor,
  pageCursorSchema,
  resourceIdSchema,
  resourceSchema,
  revisionSchema,
} from "../../src/contracts.ts";
import { compareCodeUnits } from "../../src/domain/compare.ts";
import { intrinsicDescriptors } from "../../src/domain/intrinsic-lifecycle.ts";
import { AppError } from "../../src/errors.ts";
import { graph } from "../../src/graph.ts";
import { requireDefined } from "../../src/result.ts";
import {
  cursorOf,
  feedAfter,
  fullPage,
  limitOf,
  storageEngines,
  success,
  wholeFeed,
  withScratchLocation,
  withStore,
} from "./storage-engines.ts";

// Scope behaviors the TLA+ traces leave out. Lifecycle, replay, reopen, and
// pinned reads are traced in resource-lifecycle-conformance.ts, snapshot and
// feed paging in pagination-conformance.ts, and racing writes in
// commit-race-conformance.ts.

function resource(
  body: NonNullable<JsonValue>,
): Readonly<{ type: string; body: NonNullable<JsonValue> }> {
  return { type: "example/note", body };
}

const CONCURRENT_OPENS = 4;
const refused = { ok: false, error: { code: "invalid-parameter" } } as const;

describe.each(storageEngines)("TypeGraph $name BDP storage", (engine) => {
  it("pages identities in code unit order across the surrogate range", async () => {
    const ids = ["b", "", "𐀀", "a"].map((id) => resourceIdSchema.parse(id));
    const seen = await withStore(engine.open(), async (store) => {
      for (const id of ids)
        success(
          await store.put({
            id,
            resource: resource(id),
            guards: {},
            context: {},
          }),
        );
      const listed: string[] = [];
      let after: PageCursor | undefined;
      do {
        const page = success(
          await store.enumerate({
            limit: limitOf(1),
            ...(after === undefined ? {} : { after }),
          }),
        );
        listed.push(...page.items.map((item) => item.id.id));
        after = cursorOf(page);
      } while (after !== undefined);
      return listed;
    });
    expect(seen).toEqual(ids.toSorted(compareCodeUnits));
    expect(seen).toEqual(["a", "b", "𐀀", ""]);
  });

  it("fills an omitted window to the advertised maximum on each paged read", async () => {
    const id = resourceIdSchema.parse("history");
    await withStore(engine.open(), async (store) => {
      await Promise.all(
        Array.from({ length: LIMITS.pageMaximum + 1 }, async (_, index) => {
          const other = resourceIdSchema.parse(
            `item-${String(index).padStart(3, "0")}`,
          );
          for (const target of [other, id])
            success(
              await store.put({
                id: target,
                context: {},
                guards: {},
                resource: resource(index),
              }),
            );
        }),
      );
      const firstHistory = success(await store.revisions({ ...fullPage, id }));
      for (const page of [
        success(await store.enumerate(fullPage)),
        firstHistory,
        success(await store.pull(wholeFeed)),
      ]) {
        expect(page.items).toHaveLength(LIMITS.pageMaximum);
        expect(page.cursor).toBeDefined();
      }
      const tail = success(
        await store.revisions({
          ...fullPage,
          id,
          after: requireDefined(
            cursorOf(firstHistory),
            "History cursor missing",
          ),
        }),
      );
      expect(tail).toStrictEqual({
        items: [expect.any(Object)],
        origin: firstHistory.origin,
      });
    });
  });

  it("retains pinned intrinsic bodies through rollback, configuration changes, and reopen", async () => {
    const id = resourceIdSchema.parse("sys/capabilities");
    const channelId = resourceIdSchema.parse("sys/changes");
    const channel = resourceSchema.parse({
      id: { id: channelId, rev: "source" },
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
    const beforeCommit = () => {
      if (failCommit)
        throw new AppError(
          "internal",
          "Injected intrinsic configuration fault",
        );
    };
    await withScratchLocation(async (location) => {
      const saved = await withStore(
        engine.open({ location, beforeCommit }),
        async (first) => {
          const feed = success(await first.pull(wholeFeed));
          success(
            await first.put({
              id: resourceIdSchema.parse("ordinary"),
              resource: resource({ note: true }),
              guards: {},
              context: {},
            }),
          );
          const both = intrinsicDescriptors({
            capabilities: initial,
            changes: channel,
          });
          await first.configureIntrinsics(both);
          await first.configureIntrinsics(both);
          expect(
            success(await first.revisions({ ...fullPage, id })).items,
          ).toEqual([initial]);
          const list = success(await first.enumerate({ limit: limitOf(1) }));
          expect(list.items.map((item) => item.id.id)).toEqual(["ordinary"]);
          failCommit = true;
          await expect(
            first.configureIntrinsics(
              intrinsicDescriptors({ capabilities: changed }),
            ),
          ).rejects.toThrow();
          expect(success(await first.get({ id }))).toEqual(initial);
          expect(success(await first.get({ id: channelId }))).toEqual(channel);
          return {
            feed: feed.cursor,
            list: requireDefined(cursorOf(list), "List cursor missing"),
          };
        },
      );
      await withStore(engine.open({ location }), async (reopened) => {
        await reopened.configureIntrinsics(
          intrinsicDescriptors({ capabilities: changed }),
        );
        expect(success(await reopened.get({ id }))).toEqual(changed);
        expect(
          success(
            await reopened.get({
              id,
              revision: revisionSchema.parse("initial"),
            }),
          ),
        ).toEqual(initial);
        expect(
          success(await reopened.enumerate({ ...fullPage, after: saved.list }))
            .items,
        ).toEqual([initial, channel]);
        expect(await reopened.get({ id: channelId })).toEqual({
          ok: false,
          error: { code: "resource-not-found" },
        });
        expect(
          success(
            await reopened.get({
              id: channelId,
              revision: revisionSchema.parse("source"),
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
        expect(
          success(await reopened.enumerate({ ...fullPage, where })).items,
        ).toEqual([changed]);
        const firstHistory = success(
          await reopened.revisions({ id, limit: limitOf(1) }),
        );
        await reopened.configureIntrinsics(
          intrinsicDescriptors({ capabilities: initial }),
        );
        const resumed = success(
          await reopened.revisions({
            ...fullPage,
            id,
            after: requireDefined(
              cursorOf(firstHistory),
              "History cursor missing",
            ),
          }),
        );
        expect(resumed).toEqual({
          items: [changed],
          origin: firstHistory.origin,
        });
        const reactivated = success(await reopened.get({ id }));
        expect(reactivated.body).toEqual(initial.body);
        expect(reactivated.id.rev).not.toBe(initial.id.rev);
        expect(
          success(await reopened.revisions({ ...fullPage, id })).items,
        ).toEqual([initial, changed, reactivated]);
        expect(
          success(await reopened.pull(feedAfter(saved.feed))).items.map(
            (item) => item.ordinal,
          ),
        ).toEqual([1]);
      });
    });
  });

  it("binds signed cursors to their scope, stream and selection", async () => {
    const where = filterSchema.parse([
      { kind: "compare", field: ["body", "status"], op: "eq", value: "ready" },
    ]);
    await withStore(engine.open(), (store) =>
      withStore(engine.open(), async (other) => {
        for (const id of ["a", "b"])
          success(
            await store.put({
              id: resourceIdSchema.parse(id),
              resource: resource({ status: "ready" }),
              guards: {},
              context: {},
            }),
          );
        const after = requireDefined(
          cursorOf(
            success(await store.enumerate({ where, limit: limitOf(1) })),
          ),
          "Snapshot cursor missing",
        );
        expect(
          success(
            await store.enumerate({ ...fullPage, where, after }),
          ).items.map((item) => item.id.id),
        ).toEqual(["b"]);
        expect({
          selection: await store.enumerate({ ...fullPage, after }),
          stream: await store.pull(feedAfter(after)),
          scope: await other.enumerate({ ...fullPage, where, after }),
          altered: await store.enumerate({
            ...fullPage,
            where,
            after: pageCursorSchema.parse(`${after}x`),
          }),
        }).toMatchObject({
          selection: refused,
          stream: refused,
          scope: refused,
          altered: refused,
        });
      }),
    );
  });

  it.runIf(engine.concurrentStores)(
    "opens several stores at once on fresh storage and lets one of them claim an identity",
    async () => {
      const id = resourceIdSchema.parse("claimed");
      await withScratchLocation(async (location) => {
        const stores = await Promise.all(
          Array.from({ length: CONCURRENT_OPENS }, () =>
            engine.open({ location }),
          ),
        );
        try {
          const claims = await Promise.all(
            stores.map((store, index) =>
              store.put({
                id,
                resource: resource({ claimant: index }),
                guards: { expect: { kind: "absent" } },
                context: {},
              }),
            ),
          );
          const winner = claims.findIndex((claim) => claim.ok);
          expect(claims.filter((claim) => !claim.ok)).toEqual(
            Array.from({ length: CONCURRENT_OPENS - 1 }, () => ({
              ok: false,
              error: { code: "identity-taken" },
            })),
          );
          for (const store of stores)
            expect(success(await store.get({ id })).body).toEqual({
              claimant: winner,
            });
          expect(
            success(await requireDefined(stores[0], "No store").pull(wholeFeed))
              .items,
          ).toHaveLength(1);
        } finally {
          await Promise.all(stores.map((store) => store.close()));
        }
      });
    },
  );

  it("applies RFC 6902 patches transactionally while preserving opaque property names", async () => {
    const id = resourceIdSchema.parse("patch/example");
    await withStore(engine.open(), async (store) => {
      success(
        await store.put({
          id,
          resource: resource({ list: ["a", "b", "c"], "a/b": 9, "~key": 10 }),
          guards: {},
          context: {},
        }),
      );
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
      expect(success(await store.get({ id })).body).toEqual({
        list: ["b", "new", "a", false],
        "a/b": 9,
        ["__proto__"]: 9,
      });
      const rolledBack = await store.patch({
        id,
        guards: {},
        context: {},
        patch: [
          { op: "add", path: "/body/list/-", value: "rolled back" },
          { op: "copy", from: "/id", path: "/body/hidden" },
        ],
      });
      expect(rolledBack).toMatchObject(refused);
      expect(success(await store.get({ id })).id).toEqual(changed.ref);
      expect(success(await store.pull(wholeFeed)).items).toHaveLength(2);
    });
  });
});

// A backend may hold what refuses a second release, as a PostgreSQL pool refuses
// a second end, so however a store is closed its backend closes and releases once.
// Every engine's store closes through this path.
describe("closing a TypeGraph store", () => {
  it("closes and releases its backend once for concurrent and repeated closes", async () => {
    const sqlite = await createLocalSqliteStore(graph, { fulltext: false });
    const calls = { close: 0, release: 0 };
    const store = await createTypeGraphStore({
      backend: {
        store: {
          materializeIndexes: (options) => sqlite.materializeIndexes(options),
          close: () => {
            calls.close += 1;
            return sqlite.close();
          },
        },
        transaction: singleWriterTransactions(sqlite),
        call: (_what, run) => run(),
        release: () => {
          calls.release += 1;
          return Promise.resolve();
        },
      },
    });
    await expect(Promise.all([store.close(), store.close()])).resolves.toEqual([
      undefined,
      undefined,
    ]);
    await expect(store.close()).resolves.toBeUndefined();
    console.info("backend calls after three closes", calls);
    expect(calls).toStrictEqual({ close: 1, release: 1 });
  });
});
