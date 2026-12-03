import { setTimeout as wait } from "node:timers/promises";

import { createLocalSqliteStore } from "@nicia-ai/typegraph/sqlite/local";

import { guardLocal } from "../../errors.ts";
import { graph } from "../../graph.ts";
import {
  createTypeGraphStore,
  singleWriterTransactions,
  type TypeGraphStore,
  type TypeGraphStoreOptions,
} from "../typegraph.ts";

const BUSY_RETRY_LIMIT = 30;
const BUSY_BACKOFF_MAX_MS = 100;

// The local driver performs SQLite calls synchronously. Let a competing
// asynchronous TypeGraph transaction progress instead of blocking its commit
// while SQLite waits for the writer slot.
async function withBusyRetry<T>(run: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await run();
    } catch (cause) {
      const code =
        cause instanceof Error && "code" in cause ? cause.code : undefined;
      if (
        typeof code !== "string" ||
        !code.startsWith("SQLITE_BUSY") ||
        attempt >= BUSY_RETRY_LIMIT
      )
        throw cause;
      await wait(Math.min(5 * 2 ** attempt, BUSY_BACKOFF_MAX_MS));
    }
  }
}

// SQLite is embedded, so its faults are the server's own rather than an upstream's.
function callSqlite<T>(what: string, run: () => Promise<T>): Promise<T> {
  return guardLocal(`TypeGraph SQLite ${what}`, () => withBusyRetry(run));
}

export type SqliteStoreOptions = Omit<TypeGraphStoreOptions, "backend"> &
  Readonly<{ path?: string }>;

export async function createSqliteStore(
  options: SqliteStoreOptions = {},
): Promise<TypeGraphStore> {
  const { path, ...storeOptions } = options;
  const store = await callSqlite("open", () =>
    createLocalSqliteStore(graph, {
      ...(path === undefined ? {} : { path }),
      fulltext: false,
      pragmas: { busyTimeoutMs: 0, synchronous: "full" },
    }),
  );
  return createTypeGraphStore({
    ...storeOptions,
    backend: {
      store,
      transaction: singleWriterTransactions(store),
      call: callSqlite,
    },
  });
}
