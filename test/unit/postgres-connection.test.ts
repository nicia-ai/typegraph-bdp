import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type Server, type Socket } from "node:net";

import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createPostgresStore,
  guardPool,
} from "../../src/adapters/typegraph/postgres.ts";
import { resourceIdSchema } from "../../src/contracts.ts";
import { type FaultReport, UpstreamError } from "../../src/errors.ts";
import { requireDefined } from "../../src/result.ts";
import { postgresDatabases } from "./storage-engines.ts";

const LOOPBACK = "127.0.0.1";
// As many as the pool holds, so that together they borrow every connection.
const READS_AFTER_DROP = 10;
const AUTHENTICATION_OK = message("R", Buffer.from([0, 0, 0, 0]));
const READY_FOR_QUERY = message("Z", Buffer.from("I"));
// The answer to any query that returns no rows, sent as an extended query.
const EMPTY_RESULT = Buffer.concat([
  message("1", Buffer.alloc(0)),
  message("2", Buffer.alloc(0)),
  message("n", Buffer.alloc(0)),
  message("C", Buffer.from("SELECT 0\0")),
  READY_FOR_QUERY,
]);
function message(type: string, payload: Buffer): Buffer {
  const header = Buffer.alloc(5);
  header.write(type, 0, "latin1");
  header.writeInt32BE(payload.length + 4, 1);
  return Buffer.concat([header, payload]);
}

// Speaks just enough of the PostgreSQL protocol to admit a connection, then
// drops it as a server that restarts would: at its first query, or where a
// transaction begins, every query before that having found no rows.
async function droppingServer(
  at: "query" | "transaction",
): Promise<Readonly<{ url: string; close: () => Promise<void> }>> {
  const sockets = new Set<Socket>();
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.once("data", () => {
      socket.write(Buffer.concat([AUTHENTICATION_OK, READY_FOR_QUERY]));
      socket.on("data", (sent) => {
        if (at === "query" || /begin/iu.test(sent.toString("latin1")))
          socket.destroy();
        else socket.write(EMPTY_RESULT);
      });
    });
  });
  server.listen(0, LOOPBACK);
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new TypeError("The server has no TCP address");
  return {
    url: `postgres://bdp@${LOOPBACK}:${String(address.port)}/bdp`,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      server.close();
      await once(server, "close");
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("a PostgreSQL store's connections", () => {
  it("fails an open whose lock connection drops as an upstream fault, not a process crash", async () => {
    const server = await droppingServer("query");
    const pool = new pg.Pool({ connectionString: server.url });
    try {
      const failure = await createPostgresStore({
        connection: { pool },
      }).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(UpstreamError);
      expect(failure).toMatchObject({
        message:
          "TypeGraph PostgreSQL open: Connection terminated unexpectedly",
      });
    } finally {
      await pool.end();
      await server.close();
    }
  });

  it("gets back a connection that drops as its transaction begins", async () => {
    const server = await droppingServer("transaction");
    const pool = new pg.Pool({ connectionString: server.url, max: 1 });
    const crashes: unknown[] = [];
    const onCrash = (error: unknown): void => {
      crashes.push(error);
    };
    process.on("uncaughtException", onCrash);
    try {
      // The store guards its pool from the start, whether or not it opens.
      const opened = await createPostgresStore({ connection: { pool } }).catch(
        (error: unknown) => error,
      );
      expect(opened).toBeInstanceOf(UpstreamError);
      // Only one connection fits, so a second attempt needs the first one back.
      for (let attempt = 0; attempt < 2; attempt += 1)
        await expect(
          drizzle({ client: pool }).transaction(() => Promise.resolve()),
        ).rejects.toMatchObject({
          cause: { message: "Connection terminated unexpectedly" },
        });
      expect(crashes).toStrictEqual([]);
      expect(pool.totalCount).toBe(0);
    } finally {
      process.off("uncaughtException", onCrash);
      await server.close();
    }
    await pool.end();
  });

  it("takes a dropped connection's return from its borrower as well", async () => {
    const server = await droppingServer("transaction");
    const pool = new pg.Pool({ connectionString: server.url });
    guardPool(pool);
    guardPool(pool);
    try {
      const client = await pool.connect();
      await expect(client.query("begin")).rejects.toThrow(
        "Connection terminated unexpectedly",
      );
      expect(() => {
        client.release();
      }).not.toThrow();
    } finally {
      await pool.end();
      await server.close();
    }
  });

  it("reports a dropped idle connection of its own pool as an upstream fault", async () => {
    const OriginalPool = pg.Pool;
    const created: pg.Pool[] = [];
    vi.spyOn(pg, "Pool").mockImplementation(
      class extends OriginalPool {
        constructor(config?: pg.PoolConfig) {
          super(config);
          created.push(this);
        }
      },
    );
    const server = await droppingServer("query");
    const reports: FaultReport[] = [];
    try {
      const failure = await createPostgresStore({
        connection: {
          connectionString: server.url,
          reportFault: (report) => reports.push(report),
        },
      }).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(UpstreamError);
      const [pool] = created;
      expect({ pools: created.length, ended: pool?.ended }).toEqual({
        pools: 1,
        ended: true,
      });
      // What pg-pool emits when the server drops a connection it holds idle.
      const dropped = new Error("Connection terminated unexpectedly");
      requireDefined(pool, "The store made no pool").emit("error", dropped);
      expect(reports).toHaveLength(1);
      expect(reports[0]?.error).toBeInstanceOf(UpstreamError);
      expect(reports[0]?.error).toMatchObject({
        message: "TypeGraph PostgreSQL: An idle connection failed",
        cause: dropped,
      });
    } finally {
      await server.close();
    }
  });

  it.runIf(postgresDatabases !== undefined)(
    "outlives the server ending its idle connections and closes twice",
    async () => {
      const databases = requireDefined(postgresDatabases, "No server");
      const url = await databases.database(randomUUID());
      const reports: FaultReport[] = [];
      const store = await createPostgresStore({
        connection: {
          connectionString: url,
          reportFault: (report) => reports.push(report),
        },
      });
      const missing = resourceIdSchema.parse("missing");
      try {
        expect(await store.get({ id: missing })).toMatchObject({ ok: false });
        const admin = new pg.Client({ connectionString: url });
        await admin.connect();
        try {
          await admin.query(
            "select pg_terminate_backend(pid) from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid()",
          );
        } finally {
          await admin.end();
        }
        await vi.waitFor(() => {
          expect(reports.length).toBeGreaterThan(0);
        });
        for (const report of reports)
          expect(report.error).toBeInstanceOf(UpstreamError);
        // The server ended them all at once, and a read can still borrow one
        // whose end has yet to arrive. That read fails, and costs the pool it.
        const reads = await Promise.all(
          Array.from({ length: READS_AFTER_DROP }, () =>
            store.get({ id: missing }).catch((error: unknown) => error),
          ),
        );
        expect(
          reads.filter(
            (read) => read instanceof Error && !(read instanceof UpstreamError),
          ),
        ).toStrictEqual([]);
        expect(await store.get({ id: missing })).toMatchObject({
          ok: false,
          error: { code: "resource-not-found" },
        });
      } finally {
        await store.close();
      }
      await expect(store.close()).resolves.toBeUndefined();
    },
  );
});
