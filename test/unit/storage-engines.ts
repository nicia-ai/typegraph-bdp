import { createHash, randomUUID } from "node:crypto";

import pg from "pg";

import type {
  TypeGraphStore,
  TypeGraphStoreOptions,
} from "../../src/adapters/typegraph.ts";
import { createPgliteStore } from "../../src/adapters/typegraph/pglite.ts";
import { createPostgresStore } from "../../src/adapters/typegraph/postgres.ts";
import { createSqliteStore } from "../../src/adapters/typegraph/sqlite.ts";
import { requireDefined } from "../../src/result.ts";
import { type Implementation, readProfiles } from "./conformance-model.ts";

// The scope's storage at `location` outlives every store opened on it; without
// one each store gets fresh storage of its own.
type EngineStoreOptions = Omit<TypeGraphStoreOptions, "backend"> &
  Readonly<{ location?: string }>;

export type StorageEngine = Readonly<{
  implementation: Extract<Implementation, "sqlite" | "pglite" | "postgres">;
  name: string;
  open: (options?: EngineStoreOptions) => Promise<TypeGraphStore>;
  // Whether two stores can be open on one location at once, as separate connections.
  concurrentStores: boolean;
  // The share of a trace's property runs this engine gets; see `scaledRuns`.
  traceRunScale: number;
  // Embedded engines fail as the server itself; a database server is upstream.
  faultKind: "internal" | "upstream";
}>;

// Opening a PostgreSQL store creates the schema over many statements, and PGlite
// also starts WebAssembly PostgreSQL: about 0.7s against SQLite's few milliseconds.
const SLOW_OPEN_RUN_SCALE = 0.2;
const profiles = readProfiles();
const concurrentStores = (implementation: StorageEngine["implementation"]) =>
  !("concurrent-stores" in profiles[implementation].limits);

const sqlite: StorageEngine = {
  implementation: "sqlite",
  name: profiles.sqlite.name,
  open: ({ location, ...options } = {}) =>
    createSqliteStore({
      ...options,
      ...(location === undefined ? {} : { path: location }),
    }),
  concurrentStores: concurrentStores("sqlite"),
  traceRunScale: 1,
  faultKind: "internal",
};

const pglite: StorageEngine = {
  implementation: "pglite",
  name: profiles.pglite.name,
  open: ({ location, ...options } = {}) =>
    createPgliteStore({
      ...options,
      ...(location === undefined ? {} : { dataDir: location }),
    }),
  concurrentStores: concurrentStores("pglite"),
  traceRunScale: SLOW_OPEN_RUN_SCALE,
  faultKind: "internal",
};

const POSTGRES_POOL_SIZE = 4;

// Each location becomes its own database on the server named by the variable.
function postgres(adminUrl: string): StorageEngine {
  const databases = new Map<string, Promise<string>>();
  async function createDatabase(name: string): Promise<string> {
    const admin = new pg.Client({ connectionString: adminUrl });
    await admin.connect();
    try {
      await admin.query(`create database "${name}"`);
    } finally {
      await admin.end();
    }
    const url = new URL(adminUrl);
    url.pathname = `/${name}`;
    return url.href;
  }
  function database(location: string): Promise<string> {
    const name = `bdp_test_${createHash("sha256").update(location).digest("hex").slice(0, 24)}`;
    const pending = databases.get(name) ?? createDatabase(name);
    databases.set(name, pending);
    return pending;
  }
  return {
    implementation: "postgres",
    name: profiles.postgres.name,
    open: async ({ location = randomUUID(), ...options } = {}) => {
      const pool = new pg.Pool({
        connectionString: await database(location),
        max: POSTGRES_POOL_SIZE,
      });
      const store = await createPostgresStore({
        ...options,
        connection: { pool },
      }).catch(async (cause: unknown) => {
        await pool.end();
        throw cause;
      });
      return {
        ...store,
        close: async () => {
          try {
            await store.close();
          } finally {
            await pool.end();
          }
        },
      };
    },
    concurrentStores: concurrentStores("postgres"),
    traceRunScale: SLOW_OPEN_RUN_SCALE,
    faultKind: "upstream",
  };
}

const postgresUrl =
  process.env[
    requireDefined(profiles.postgres.gate, "PostgreSQL needs a server to test")
  ];

export const storageEngines: ReadonlyArray<StorageEngine> = [
  sqlite,
  pglite,
  ...(postgresUrl === undefined ? [] : [postgres(postgresUrl)]),
];
