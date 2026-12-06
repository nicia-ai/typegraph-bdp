import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import pg from "pg";
import { afterAll } from "vitest";

import type {
  TypeGraphStore,
  TypeGraphStoreOptions,
} from "../../src/adapters/typegraph.ts";
import { createPgliteStore } from "../../src/adapters/typegraph/pglite.ts";
import { createPostgresStore } from "../../src/adapters/typegraph/postgres.ts";
import { createSqliteStore } from "../../src/adapters/typegraph/sqlite.ts";
import {
  defaultPageLimit,
  type PageCursor,
  type PageLimit,
  pageLimitSchema,
} from "../../src/contracts.ts";
import { AppError } from "../../src/errors.ts";
import { requireDefined, type Result } from "../../src/result.ts";
import type { SnapshotPage } from "../../src/store.ts";
import { type Implementation, readProfiles } from "./conformance-model.ts";

// Store reads as the handler would ask them: a full page unless a limit is named.
export const fullPage = { limit: defaultPageLimit } as const;
export const limitOf = (count: number): PageLimit =>
  pageLimitSchema.parse(count);
export const wholeFeed = {
  start: { kind: "ordinal", from: 0 },
  limit: defaultPageLimit,
} as const;
export const feedAfter = (after: PageCursor) =>
  ({ start: { kind: "cursor", after }, limit: defaultPageLimit }) as const;
export const cursorOf = <T>(page: SnapshotPage<T>): PageCursor | undefined =>
  page.head ? undefined : page.cursor;

export function success<T, E>(result: Result<T, E>): T {
  if (result.ok) return result.value;
  throw new AppError(
    "internal",
    `Expected a successful result: ${JSON.stringify(result.error)}`,
    { cause: result.error },
  );
}

// Runs against a store and closes it however the run ends.
export async function withStore<
  S extends Readonly<{ close: () => Promise<void> }>,
  T,
>(opening: Promise<S>, run: (store: S) => Promise<T>): Promise<T> {
  const store = await opening;
  try {
    return await run(store);
  } finally {
    await store.close();
  }
}

// A location no other test uses, removed with whatever was stored there.
export async function withScratchLocation<T>(
  run: (location: string) => Promise<T>,
): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), "bdp-scope-"));
  try {
    return await run(join(directory, "scope"));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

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
// The databases, and any pool a test left open on them, last until the
// importing file's tests finish.
function postgresServer(adminUrl: string) {
  const databases = new Map<string, Promise<string>>();
  const pools = new Set<pg.Pool>();
  async function administer(statement: string): Promise<void> {
    const admin = new pg.Client({ connectionString: adminUrl });
    await admin.connect();
    try {
      await admin.query(statement);
    } finally {
      await admin.end();
    }
  }
  async function createDatabase(name: string): Promise<string> {
    await administer(`create database "${name}"`);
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
  // The caller of createPostgresStore owns the pool, so it listens for the
  // faults of idle connections, which would otherwise end the process.
  async function openPool(location: string): Promise<pg.Pool> {
    const pool = new pg.Pool({
      connectionString: await database(location),
      max: POSTGRES_POOL_SIZE,
    });
    pool.on("error", (error) => {
      console.error("A PostgreSQL test connection failed while idle", error);
    });
    pools.add(pool);
    return pool;
  }
  // pg refuses to end a pool twice.
  async function endPool(pool: pg.Pool): Promise<void> {
    if (pools.delete(pool)) await pool.end();
  }
  afterAll(async () => {
    await Promise.all([...pools].map(endPool));
    await Promise.allSettled(databases.values());
    for (const name of databases.keys())
      await administer(`drop database if exists "${name}" with (force)`);
    databases.clear();
  });
  return { database, openPool, endPool };
}

function postgres(server: ReturnType<typeof postgresServer>): StorageEngine {
  return {
    implementation: "postgres",
    name: profiles.postgres.name,
    open: async ({ location = randomUUID(), ...options } = {}) => {
      const pool = await server.openPool(location);
      const store = await createPostgresStore({
        ...options,
        connection: { pool },
      }).catch(async (cause: unknown) => {
        await server.endPool(pool);
        throw cause;
      });
      return {
        ...store,
        close: async () => {
          try {
            await store.close();
          } finally {
            await server.endPool(pool);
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

// The server's databases for tests that open PostgreSQL stores of their own.
export const postgresDatabases =
  postgresUrl === undefined ? undefined : postgresServer(postgresUrl);

export const storageEngines: ReadonlyArray<StorageEngine> = [
  sqlite,
  pglite,
  ...(postgresDatabases === undefined ? [] : [postgres(postgresDatabases)]),
];
