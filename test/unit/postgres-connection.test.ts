import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type Server, type Socket } from "node:net";

import pg from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createPostgresStore } from "../../src/adapters/typegraph/postgres.ts";
import { resourceIdSchema } from "../../src/contracts.ts";
import { type FaultReport, UpstreamError } from "../../src/errors.ts";
import { requireDefined } from "../../src/result.ts";
import { postgresDatabases } from "./storage-engines.ts";

const LOOPBACK = "127.0.0.1";
const AUTHENTICATION_OK = message("R", Buffer.from([0, 0, 0, 0]));
const READY_FOR_QUERY = message("Z", Buffer.from("I"));
function message(type: string, payload: Buffer): Buffer {
  const header = Buffer.alloc(5);
  header.write(type, 0, "latin1");
  header.writeInt32BE(payload.length + 4, 1);
  return Buffer.concat([header, payload]);
}

// Speaks just enough of the PostgreSQL protocol to admit a connection, then
// drops it when the first query arrives, as a server that restarts would.
async function droppingServer(): Promise<
  Readonly<{ url: string; close: () => Promise<void> }>
> {
  const sockets = new Set<Socket>();
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.once("data", () => {
      socket.write(Buffer.concat([AUTHENTICATION_OK, READY_FOR_QUERY]));
      socket.once("data", () => socket.destroy());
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
    const server = await droppingServer();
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
    const server = await droppingServer();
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
