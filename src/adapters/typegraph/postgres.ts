import { createAdapterStoreWithSchema } from "@nicia-ai/typegraph";
import { createPostgresBackend } from "@nicia-ai/typegraph/adapters/drizzle/postgres";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";

import { AppError, guardUpstream } from "../../errors.ts";
import { graph } from "../../graph.ts";
import {
  createTypeGraphStore,
  type TypeGraphStore,
  type TypeGraphStoreOptions,
} from "../typegraph.ts";

const LOCK_NAMESPACE = `typegraph-bdp:${graph.id}`;

// A PostgreSQL server is a separate system, so its faults are upstream ones.
function callPostgres<T>(what: string, run: () => Promise<T>): Promise<T> {
  return guardUpstream(`TypeGraph PostgreSQL ${what}`, run);
}

// A caller-owned pool outlives the store. A connection string gives the store a
// pool of its own, which closing the store ends.
type PostgresConnection =
  Readonly<{ pool: pg.Pool }> | Readonly<{ connectionString: string }>;

export type PostgresStoreOptions = Omit<TypeGraphStoreOptions, "backend"> &
  Readonly<{ connection: PostgresConnection }>;

// TypeGraph creates its tables with CREATE TABLE IF NOT EXISTS, which PostgreSQL
// does not make safe against a concurrent creator. Stores opening one database
// take turns on a session lock held by a connection outside the pool, so a pool
// of any size can open.
async function serializeOpen<T>(
  pool: pg.Pool,
  run: () => Promise<T>,
): Promise<T> {
  const client = new pg.Client(pool.options);
  await client.connect();
  try {
    await client.query("select pg_advisory_lock(hashtextextended($1, 0))", [
      `${LOCK_NAMESPACE}:open`,
    ]);
    return await run();
  } finally {
    await client.end();
  }
}

function connect(
  connection: PostgresConnection,
): Readonly<{ pool: pg.Pool; release: () => Promise<void> }> {
  if ("pool" in connection)
    return { pool: connection.pool, release: () => Promise.resolve() };
  const pool = new pg.Pool({
    connectionString: connection.connectionString,
  });
  return { pool, release: () => pool.end() };
}

export async function createPostgresStore(
  options: PostgresStoreOptions,
): Promise<TypeGraphStore> {
  const { connection, ...storeOptions } = options;
  const { pool, release } = connect(connection);
  const backend = createPostgresBackend(drizzle({ client: pool }), {
    fulltext: false,
    vector: false,
  });
  const [opened] = await callPostgres("open", () =>
    serializeOpen(pool, () => createAdapterStoreWithSchema(graph, backend)),
  ).catch(async (cause: unknown) => {
    await release();
    throw cause;
  });
  const writeLock = sql`select pg_advisory_xact_lock(hashtextextended(${`${LOCK_NAMESPACE}:write`}, 0))`;
  return createTypeGraphStore({
    ...storeOptions,
    backend: {
      store: opened,
      release,
      // Writers queue on a scope-wide transaction lock taken before their first
      // read. Under read committed every later statement then sees each commit
      // that preceded the lock. Reads take one repeatable-read snapshot.
      transaction: (run, mode) =>
        mode === "read_only" ?
          opened.transaction(run, {
            accessMode: "read_only",
            isolationLevel: "repeatable_read",
          })
        : opened.transaction(
            async (tx) => {
              if (tx.sqlAvailability !== "available")
                throw new AppError(
                  "internal",
                  "The PostgreSQL write lock needs the native transaction",
                );
              await tx.sql.execute(writeLock);
              return run(tx);
            },
            { accessMode: "read_write", isolationLevel: "read_committed" },
          ),
      call: callPostgres,
    },
  });
}
