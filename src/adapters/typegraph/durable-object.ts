import { createAdapterStoreWithSchema } from "@nicia-ai/typegraph";
import { createSqliteBackend } from "@nicia-ai/typegraph/adapters/drizzle/sqlite";
import { drizzle } from "drizzle-orm/durable-sqlite";

import { guardLocal } from "../../errors.ts";
import { graph } from "../../graph.ts";
import {
  createTypeGraphStore,
  singleWriterTransactions,
  type TypeGraphStore,
  type TypeGraphStoreOptions,
} from "../typegraph.ts";

// The object's SQLite database is embedded in it, so its faults are the server's own.
function callDurableObject<T>(what: string, run: () => Promise<T>): Promise<T> {
  return guardLocal(`TypeGraph Durable Object ${what}`, run);
}

export type DurableObjectStoreOptions = Omit<TypeGraphStoreOptions, "backend"> &
  Readonly<{ storage: DurableObjectStorage }>;

// A Durable Object's requests interleave wherever one awaits; its input gate
// holds back new events only while a storage call is in flight. Every scope
// read and write runs in a TypeGraph transaction, and on an object's storage
// TypeGraph queues its transactions one at a time and runs each through
// `storage.transaction`. So the object is the scope's single writer, and no
// transaction observes another's uncommitted writes.
export async function createDurableObjectStore(
  options: DurableObjectStoreOptions,
): Promise<TypeGraphStore> {
  const { storage, ...storeOptions } = options;
  const backend = createSqliteBackend(drizzle(storage), { fulltext: false });
  const [opened] = await callDurableObject("open", () =>
    createAdapterStoreWithSchema(graph, backend),
  );
  return createTypeGraphStore({
    ...storeOptions,
    backend: {
      store: opened,
      transaction: singleWriterTransactions(opened),
      call: callDurableObject,
    },
  });
}
