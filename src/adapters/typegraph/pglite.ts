import { open, readFile, unlink } from "node:fs/promises";

import { createLocalPgliteStore } from "@nicia-ai/typegraph/postgres/pglite";

import { AppError, guardLocal } from "../../errors.ts";
import { graph } from "../../graph.ts";
import {
  createTypeGraphStore,
  singleWriterTransactions,
  type TypeGraphStore,
  type TypeGraphStoreOptions,
} from "../typegraph.ts";

// PGlite is embedded, so its faults are the server's own rather than an upstream's.
function callPglite<T>(what: string, run: () => Promise<T>): Promise<T> {
  return guardLocal(`TypeGraph PGlite ${what}`, run);
}

function errorCode(cause: unknown): unknown {
  return cause instanceof Error && "code" in cause ? cause.code : undefined;
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (cause) {
    return errorCode(cause) === "EPERM";
  }
}

async function createLockFile(path: string): Promise<boolean> {
  try {
    const handle = await open(path, "wx");
    try {
      await handle.writeFile(String(process.pid));
    } finally {
      await handle.close();
    }
    return true;
  } catch (cause) {
    if (errorCode(cause) === "EEXIST") return false;
    throw cause;
  }
}

// PGlite neither shares a data directory nor detects a second instance on one:
// both would run as separate databases over the same files. A lock file beside
// the directory admits one store at a time and is reclaimed from a dead process.
async function claimDataDir(dataDir: string): Promise<() => Promise<void>> {
  const path = `${dataDir}.lock`;
  const release = () => unlink(path);
  if (await createLockFile(path)) return release;
  const holder = Number(await readFile(path, "utf8"));
  if (Number.isSafeInteger(holder) && holder > 0 && isRunning(holder))
    throw new AppError(
      "internal",
      `PGlite data directory ${dataDir} is open in process ${holder}`,
    );
  await unlink(path);
  if (await createLockFile(path)) return release;
  throw new AppError(
    "internal",
    `PGlite data directory ${dataDir} was claimed concurrently`,
  );
}

export type PgliteStoreOptions = Omit<TypeGraphStoreOptions, "backend"> &
  Readonly<{ dataDir?: string }>;

export async function createPgliteStore(
  options: PgliteStoreOptions = {},
): Promise<TypeGraphStore> {
  const { dataDir, ...storeOptions } = options;
  const release =
    dataDir === undefined ? undefined : (
      await callPglite("lock", () => claimDataDir(dataDir))
    );
  const opened = await callPglite("open", () =>
    createLocalPgliteStore(graph, {
      ...(dataDir === undefined ? {} : { dataDir }),
      fulltext: false,
      vector: false,
    }),
  ).catch(async (cause: unknown) => {
    await release?.();
    throw cause;
  });
  return createTypeGraphStore({
    ...storeOptions,
    backend: {
      store: opened,
      transaction: singleWriterTransactions(opened),
      call: callPglite,
      ...(release === undefined ? {} : { release }),
    },
  });
}
