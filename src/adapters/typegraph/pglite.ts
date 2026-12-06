import { createLocalPgliteStore } from "@nicia-ai/typegraph/postgres/pglite";

import { AppError, guardLocal } from "../../errors.ts";
import { graph } from "../../graph.ts";
import { assertNever } from "../../result.ts";
import {
  createTypeGraphStore,
  singleWriterTransactions,
  type TypeGraphStore,
  type TypeGraphStoreOptions,
} from "../typegraph.ts";
import {
  acquireDataDirLock,
  type DataDirLock,
  type DataDirLockRefusal,
} from "./data-dir-lock.ts";

// PGlite is embedded, so its faults are the server's own rather than an upstream's.
function callPglite<T>(what: string, run: () => Promise<T>): Promise<T> {
  return guardLocal(`TypeGraph PGlite ${what}`, run);
}

function refusalMessage(dataDir: string, refusal: DataDirLockRefusal): string {
  const subject = `PGlite data directory ${dataDir}`;
  switch (refusal.reason) {
    case "held":
      return `${subject} is open in process ${refusal.pid}`;
    case "reclaiming":
      return `${subject} is being reclaimed by process ${refusal.pid}`;
    case "unreadable":
      return `${subject} is locked by ${refusal.path}, which names no holder; remove it once no process uses the directory`;
    case "contended":
      return `${subject} changed hands on every attempt to open it`;
    default:
      return assertNever(refusal, "data directory lock refusal");
  }
}

// PGlite neither shares a data directory nor detects a second instance on one:
// both would run as separate databases over the same files.
async function claimDataDir(dataDir: string): Promise<DataDirLock> {
  const claimed = await acquireDataDirLock({ dataDir });
  if (!claimed.ok)
    throw new AppError("internal", refusalMessage(dataDir, claimed.error));
  return claimed.value;
}

export type PgliteStoreOptions = Omit<TypeGraphStoreOptions, "backend"> &
  Readonly<{ dataDir?: string }>;

export async function createPgliteStore(
  options: PgliteStoreOptions = {},
): Promise<TypeGraphStore> {
  const { dataDir, ...storeOptions } = options;
  const lock =
    dataDir === undefined ? undefined : (
      await callPglite("lock", () => claimDataDir(dataDir))
    );
  const release =
    lock === undefined ? undefined : () => callPglite("unlock", lock.release);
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
