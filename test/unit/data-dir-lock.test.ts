import { spawnSync } from "node:child_process";
import { access, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import { describe, expect, it } from "vitest";

import {
  acquireDataDirLock,
  type DataDirLock,
  lockPathOf,
  type LockStep,
} from "../../src/adapters/typegraph/data-dir-lock.ts";
import { createPgliteStore } from "../../src/adapters/typegraph/pglite.ts";
import { resourceIdSchema } from "../../src/contracts.ts";
import { success, withScratchLocation, withStore } from "./storage-engines.ts";

// The protocol's interleavings are model-checked and traced in
// data-dir-lock-conformance.ts; these cover what the model leaves out: the
// PGlite store around the lock, the on-disk format, and a lock file changed
// behind the holder's back.

async function acquired(dataDir: string): Promise<DataDirLock> {
  return success(await acquireDataDirLock({ dataDir }));
}

describe("PGlite data directory", () => {
  it("admits one store at a time and reclaims a lock left by a dead process", async () => {
    await withScratchLocation(async (dataDir) => {
      const lock = lockPathOf(dataDir);
      const id = resourceIdSchema.parse("kept");
      await withStore(createPgliteStore({ dataDir }), async (first) => {
        await expect(createPgliteStore({ dataDir })).rejects.toThrow(
          `is open in process ${String(process.pid)}`,
        );
        success(
          await first.put({
            id,
            resource: { type: "example/note", body: { kept: true } },
            guards: {},
            context: {},
          }),
        );
      });
      await expect(access(lock)).rejects.toThrow();

      const exited = spawnSync(process.execPath, ["-e", ""]);
      await writeFile(
        lock,
        JSON.stringify({ pid: exited.pid, token: "exited-holder" }),
      );
      const kept = await withStore(createPgliteStore({ dataDir }), (reopened) =>
        reopened.get({ id }),
      );
      expect(success(kept).body).toEqual({ kept: true });
      await expect(access(lock)).rejects.toThrow();
      expect(
        (await readdir(dirname(dataDir))).filter((name) =>
          name.startsWith("scope."),
        ),
      ).toEqual([]);
    });
  });
});

describe("Data directory lock", () => {
  it.each([
    ["an empty file, as a holder caught mid-write", ""],
    ["a bare pid", "12345"],
    ["a token that escapes the directory", '{"pid":1,"token":"../x"}'],
    ["a non-positive pid", '{"pid":0,"token":"zero"}'],
  ])("treats %s as held and leaves it in place", async (_label, content) => {
    await withScratchLocation(async (dataDir) => {
      const lock = lockPathOf(dataDir);
      await writeFile(lock, content);
      expect(await acquireDataDirLock({ dataDir })).toEqual({
        ok: false,
        error: { reason: "unreadable", path: lock },
      });
      expect(await readFile(lock, "utf8")).toBe(content);
      await expect(createPgliteStore({ dataDir })).rejects.toThrow(
        `is locked by ${lock}, which names no holder`,
      );
    });
  });

  it("releases only a lock that still names its own acquisition", async () => {
    await withScratchLocation(async (dataDir) => {
      const lock = lockPathOf(dataDir);
      const held = await acquired(dataDir);
      // An operator removed the lock and another process took the directory.
      const other = JSON.stringify({ pid: process.pid, token: "other-holder" });
      await writeFile(lock, other);
      await held.release();
      expect(await readFile(lock, "utf8")).toBe(other);
    });
  });

  it("shares one release between repeated calls", async () => {
    await withScratchLocation(async (dataDir) => {
      const steps: LockStep[] = [];
      const held = success(
        await acquireDataDirLock({
          dataDir,
          beforeStep: async (step) => {
            steps.push(step);
            await Promise.resolve();
          },
        }),
      );
      // A second release racing the first could otherwise confirm ownership,
      // then remove a lock another process published after the first removal.
      await Promise.all([held.release(), held.release()]);
      await held.release();
      expect(steps).toEqual(["publish", "confirm", "remove"]);
      const next = await acquired(dataDir);
      await held.release();
      await expect(access(lockPathOf(dataDir))).resolves.toBeUndefined();
      await next.release();
    });
  });
});
