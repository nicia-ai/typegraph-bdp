import { createLocalSqliteStore } from "@nicia-ai/typegraph/sqlite/local";
import { describe, expect, it } from "vitest";

import {
  createTypeGraphStore,
  singleWriterTransactions,
} from "../../src/adapters/typegraph.ts";
import { REPLAY_RETENTION_MS } from "../../src/adapters/typegraph/replay.ts";
import {
  LIMITS,
  type PageCursor,
  pageCursorSchema,
  revisionSchema,
} from "../../src/contracts.ts";
import { AppError } from "../../src/errors.ts";
import { graph } from "../../src/graph.ts";
import { requireDefined } from "../../src/result.ts";
import type { BdpStore } from "../../src/store.ts";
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
import { acmeAuthority, widgetPackage } from "./host-package.ts";
import {
  fullPage,
  limitOf,
  storageEngines,
  success,
  withScratchLocation,
  withStore,
} from "./storage-engines.ts";

// Scope behaviors the TLA+ traces leave out. Lifecycle, replay, reopen, and
// pinned reads are traced in resource-lifecycle-conformance.ts, history, export
// and log paging in pagination-conformance.ts, and racing writes in
// commit-race-conformance.ts.

const CONCURRENT_OPENS = 4;
const refused = { ok: false, error: { code: "invalid-parameter" } } as const;

const note = (id: string, body: unknown) => ({
  type: "example/note",
  body,
  requestedId: { kind: "exact", value: id },
});

// Every ID a live walk delivers, read in windows of `limit`.
async function listed(
  store: Required<Pick<BdpStore, "list">>,
  limit: number,
): Promise<ReadonlyArray<string>> {
  const ids: string[] = [];
  for (;;) {
    const items = await store.list({
      after: ids.at(-1) ?? "",
      limit: limitOf(limit),
    });
    ids.push(...items.map((item) => item.id.id));
    if (items.length === 0) return ids;
  }
}

describe.each(storageEngines)("TypeGraph $name BDP storage", (engine) => {
  it("lists every current resource once in UTF-8 byte order, whatever the window", async () => {
    const ids = ["b", "\uE000", "\u{10000}", "a", "t~", "sy"];
    await withStore(engine.open(), async (store) => {
      for (const id of ids) valueOf(await core(store, "create", note(id, id)));
      valueOf(await core(store, "create", note("gone", {})));
      valueOf(await core(store, "delete", { target: { id: "gone" } }));
      const inventory = [
        ...ids,
        store.capabilities.id.id,
        ...store.descriptors.map(({ id }) => id.id),
      ].toSorted((left, right) =>
        Buffer.compare(Buffer.from(left), Buffer.from(right)),
      );
      expect(inventory.slice(-2)).toStrictEqual(["\uE000", "\u{10000}"]);
      for (const limit of [1, 7, LIMITS.pageMaximum])
        expect(await listed(store, limit)).toStrictEqual(inventory);
    });
  });

  it("keeps every descriptor revision it ever served through a rollback, an upgrade and a removal", async () => {
    const id = idOf("sys/packages/acme/Widget");
    const older = widgetPackage({ version: "1.0.0", about: "First." });
    const newer = widgetPackage({ version: "2.0.0", about: "Second." });
    await withScratchLocation(async (location) => {
      const first = await withStore(
        engine.open({ location, packages: [older] }),
        async (store) => {
          valueOf(
            await core(store, "create", {
              type: "Widget",
              body: { name: "kept" },
              requestedId: { kind: "exact", value: "kept" },
            }),
          );
          return success(await store.get({ id }));
        },
      );
      await withStore(
        engine.open({ location, packages: [newer] }),
        async (store) => {
          const second = success(await store.get({ id }));
          expect(second.id.rev).not.toBe(first.id.rev);
          const history = success(await store.revisions({ ...fullPage, id }));
          expect(history.items).toStrictEqual([first, second]);
          expect(
            success(
              await store.get({
                id,
                revision: revisionSchema.parse(first.id.rev),
              }),
            ),
          ).toStrictEqual(first);
          // A resource keeps the type it was created under.
          expect(success(await store.get({ id: idOf("kept") }))).toMatchObject({
            type: "Widget",
            authority: acmeAuthority("1.0.0"),
          });
        },
      );
      await withStore(engine.open({ location }), async (store) => {
        expect(await store.get({ id })).toMatchObject({
          ok: false,
          error: { code: "resource-erased" },
        });
        expect(
          success(
            await store.get({
              id,
              revision: revisionSchema.parse(first.id.rev),
            }),
          ),
        ).toStrictEqual(first);
        // Installing and removing packages commits nothing.
        expect((await wholeLog(store)).map(({ kind }) => kind)).toStrictEqual([
          "call-enter",
          "created",
          "call-leave",
        ]);
      });
    });
  });

  it("refuses to reopen under an authority that now defines something else", async () => {
    const published = widgetPackage({ version: "1.0.0", about: "First." });
    const altered = widgetPackage({
      version: "1.0.0",
      about: "Rewritten in place.",
    });
    await withScratchLocation(async (location) => {
      await withStore(engine.open({ location, packages: [published] }), () =>
        Promise.resolve(),
      );
      await expect(
        engine.open({ location, packages: [altered] }),
      ).rejects.toThrow(`different definition of ${acmeAuthority("1.0.0")}`);
      await withStore(
        engine.open({ location, packages: [published] }),
        async (store) => {
          expect(
            success(await store.get({ id: idOf("sys/packages/acme/Widget") }))
              .id.rev,
          ).toBeDefined();
        },
      );
    });
  });

  it("binds signed cursors to their scope, read and controls", async () => {
    await withStore(engine.open(), (store) =>
      withStore(engine.open(), async (other) => {
        for (const id of ["a", "b"]) {
          valueOf(await core(store, "create", note(id, { n: 0 })));
          for (const n of [1, 2])
            valueOf(
              await core(store, "update", {
                target: { id },
                body: { kind: "replace", value: { n } },
              }),
            );
        }
        const limit = limitOf(1);
        const id = idOf("a");
        const history = requireDefined(
          success(await store.revisions({ id, limit })).cursor,
          "History cursor missing",
        );
        const opened = success(await store.export({ history: true, limit: 1 }));
        for await (const batch of opened.records) expect(batch).toBeDefined();
        const closing = opened.closing();
        const backup: PageCursor = requireDefined(
          "next" in closing ? closing.next : undefined,
          "Export cursor missing",
        );
        expect(
          success(
            await store.revisions({ ...fullPage, id, after: history }),
          ).items.map((item) => item.body),
        ).toStrictEqual([{ n: 1 }, { n: 2 }]);
        const altered = pageCursorSchema.parse(`${history}x`);
        expect({
          resource: await store.revisions({
            id: idOf("b"),
            limit,
            after: history,
          }),
          read: await store.revisions({ id, limit, after: backup }),
          scope: await other.revisions({ id, limit, after: history }),
          altered: await store.revisions({ id, limit, after: altered }),
          history: await store.export({
            history: false,
            limit: 1,
            after: backup,
          }),
          export: await store.export({
            history: true,
            limit: 1,
            after: history,
          }),
        }).toMatchObject({
          resource: refused,
          read: refused,
          scope: refused,
          altered: refused,
          history: refused,
          export: refused,
        });
      }),
    );
  });

  it("forgets a key only after the window it promises", async () => {
    let now = Date.parse("2026-12-20T00:00:00.000Z");
    const clock = () => new Date(now);
    await withStore(engine.open({ clock }), async (store) => {
      const keyed = (idempotencyKey: string, id: string) =>
        send(store, coreOperation("create"), {
          arguments: note(id, {}),
          idempotencyKey,
        });
      const first = success(await keyed("once", "a"));
      now += REPLAY_RETENTION_MS;
      valueOf(await keyed("sweeps", "b"));
      expect(success(await keyed("once", "a"))).toStrictEqual(first);
      expect(problemCode(await keyed("once", "c"))).toBe("invalid-parameter");
      now += 1;
      valueOf(await keyed("sweeps-again", "d"));
      expect(resourceOf(await keyed("once", "c")).id.id).toBe("c");
    });
  });

  it("rolls back every effect, frame and key of a commit that fails", async () => {
    let failing = false;
    const beforeCommit = () => {
      if (failing) throw new AppError("internal", "Injected commit fault");
    };
    await withStore(engine.open({ beforeCommit }), async (store) => {
      const keyed = () =>
        send(store, coreOperation("create"), {
          arguments: note("a", { big: "x".repeat(50_000) }),
          idempotencyKey: "retried",
        });
      failing = true;
      await expect(keyed()).rejects.toThrow("Injected commit fault");
      const records = [
        { id: { id: "b" }, type: "example/note", body: {} },
      ] as const;
      const restore = {
        history: false,
        records,
        dryRun: false,
        conflict: "fail",
      } as const;
      await expect(store.import(restore)).rejects.toThrow(
        "Injected commit fault",
      );
      failing = false;
      expect(await wholeLog(store)).toStrictEqual([]);
      expect(await exported(store, true)).toStrictEqual([]);
      expect(resourceOf(await keyed()).id.id).toBe("a");
      expect(success(await store.import(restore))).toMatchObject({
        created: 1,
      });
    });
  });

  it.runIf(engine.concurrentStores)(
    "opens several stores at once on fresh storage and lets one of them claim an identity",
    async () => {
      await withScratchLocation(async (location) => {
        const stores = await Promise.all(
          Array.from({ length: CONCURRENT_OPENS }, () =>
            engine.open({ location }),
          ),
        );
        try {
          const claims = await Promise.all(
            stores.map((store, claimant) =>
              core(store, "create", note("claimed", { claimant })),
            ),
          );
          const codes = claims.map(problemCode);
          const winner = codes.indexOf(undefined);
          expect(codes.toSorted()).toStrictEqual(
            [
              ...Array.from(
                { length: CONCURRENT_OPENS - 1 },
                () => "identity-taken",
              ),
              undefined,
            ].toSorted(),
          );
          for (const store of stores)
            expect(
              success(await store.get({ id: idOf("claimed") })).body,
            ).toStrictEqual({ claimant: winner });
          const kinds = (
            await wholeLog(requireDefined(stores[0], "No store"))
          ).map(({ kind }) => kind);
          expect(kinds.filter((kind) => kind === "created")).toHaveLength(1);
          expect(kinds.filter((kind) => kind === "call-leave")).toHaveLength(
            CONCURRENT_OPENS,
          );
        } finally {
          await Promise.all(stores.map((store) => store.close()));
        }
      });
    },
  );

  it("wakes a follower when a commit lands, when it leaves and when the store closes", async () => {
    const store = await engine.open();
    const wakes = (signal = new AbortController().signal) =>
      store.changes.next(signal);
    const committed = wakes();
    valueOf(await core(store, "create", note("a", {})));
    await expect(committed).resolves.toBeUndefined();
    const leaving = new AbortController();
    const left = wakes(leaving.signal);
    leaving.abort();
    await expect(left).resolves.toBeUndefined();
    const closed = wakes();
    await store.close();
    await expect(closed).resolves.toBeUndefined();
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
