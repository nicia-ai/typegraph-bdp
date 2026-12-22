import { randomUUID } from "node:crypto";

import { createAdapterStoreWithSchema } from "@nicia-ai/typegraph";
import { createPostgresBackend } from "@nicia-ai/typegraph/adapters/drizzle/postgres";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";

import {
  AppError,
  type FaultReporter,
  guardUpstream,
  reportToConsole,
  UpstreamError,
} from "../../errors.ts";
import { graph } from "../../graph.ts";
import {
  createTypeGraphStore,
  type TypeGraphStore,
  type TypeGraphStoreOptions,
} from "../typegraph.ts";

const LOCK_NAMESPACE = `typegraph-bdp:${graph.id}`;
const SERVICE = "TypeGraph PostgreSQL";

// A PostgreSQL server is a separate system, so its faults are upstream ones.
function callPostgres<T>(what: string, run: () => Promise<T>): Promise<T> {
  return guardUpstream(`${SERVICE} ${what}`, run);
}

// pg emits `error` on a pool when one of its idle connections drops, and Node
// ends the process when nothing listens. A caller-owned pool outlives the store,
// and its owner must listen. A connection string gives the store a pool of its
// own, which reports those faults to `reportFault`, the console by default, and
// which closing the store ends. A pool replaces a dropped connection when next
// used, and a call that cannot connect fails as an UpstreamError.
type PostgresConnection =
  | Readonly<{ pool: pg.Pool }>
  | Readonly<{ connectionString: string; reportFault?: FaultReporter }>;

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
  // pg also emits a dropped connection's fault, which would end the process. The
  // lock query fails with it, and once the lock is held the open finishes on the
  // pool, so the event needs no handling of its own.
  client.on("error", () => undefined);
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

const guardedPools = new WeakSet<pg.Pool>();

// Makes a pool outlive connections that drop while in use. pg stops listening
// to a connection it has lent out, so the drop would end the process, and
// Drizzle never returns one that drops as its transaction begins, which costs
// the pool that slot and keeps it from ever ending. The query in flight fails
// with the same fault, so the drop needs no report of its own.
export function guardPool(pool: pg.Pool): void {
  if (guardedPools.has(pool)) return;
  guardedPools.add(pool);
  const listening = new WeakSet<pg.PoolClient>();
  const lent = new WeakSet<pg.PoolClient>();
  pool.on("acquire", (client) => {
    lent.add(client);
    if (listening.has(client)) return;
    listening.add(client);
    client.on("error", (error) => {
      if (!lent.has(client)) return;
      client.release(error);
      // Its borrower may return it too, and pg refuses a second return.
      client.release = () => undefined;
    });
  });
  pool.on("release", (_error, client) => {
    lent.delete(client);
  });
}

function connect(
  connection: PostgresConnection,
): Readonly<{ pool: pg.Pool; release: () => Promise<void> }> {
  if ("pool" in connection) {
    guardPool(connection.pool);
    return { pool: connection.pool, release: () => Promise.resolve() };
  }
  const { connectionString, reportFault = reportToConsole } = connection;
  const pool = new pg.Pool({ connectionString });
  guardPool(pool);
  pool.on("error", (error) => {
    reportFault({
      error: new UpstreamError(SERVICE, "An idle connection failed", {
        cause: error,
      }),
      cause: randomUUID(),
    });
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
