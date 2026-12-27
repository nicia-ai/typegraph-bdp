#!/usr/bin/env node
import { once } from "node:events";

import { z } from "zod";

import { openNiciaStore } from "./adapters/nicia.ts";
import { openSqliteReplies } from "./adapters/nicia/sqlite-replies.ts";
import { errorMessage, guardLocal, ValidationError } from "./errors.ts";
import {
  authorizeBearer,
  bearerTokenSchema,
  digestBearer,
} from "./http/bearer.ts";
import { scopeUrlSchema } from "./http/discovery.ts";
import { createBdpHandler } from "./http/handler.ts";
import { createNodeServer } from "./node-server.ts";
import { parseSettings } from "./parsing.ts";
import { assertNever } from "./result.ts";
import type { BdpStore } from "./store.ts";

const usage = `Usage: typegraph-bdp <sqlite|pglite|postgres|nicia>

Every mode requires BDP_BASE_URL. The listener defaults to 127.0.0.1:8787
and can be configured with BDP_HOST and BDP_PORT. BDP_TOKEN, a bearer
token of at least 32 characters, protects all routes but the root and is
required for Nicia or a non-loopback listener. BDP_ABOUT describes the scope
to anyone who reads its root.

sqlite:   BDP_SQLITE_PATH
pglite:   BDP_PGLITE_DIR
postgres: BDP_POSTGRES_URL
nicia:    NICIA_API_ORIGIN, NICIA_BRAIN, NICIA_BRAIN_ID, NICIA_BRAIN_KEY
          NICIA_REPLY_LOG, a SQLite file, lets writes carry idempotency keys

A store setting of another mode is refused.
`;

const loopbackHosts = new Set(["localhost", "127.0.0.1", "::1"]);
const modeSchema = z.enum(["sqlite", "pglite", "postgres", "nicia"]);
type Mode = z.infer<typeof modeSchema>;
const commandSchema = z
  .tuple([z.union([modeSchema, z.enum(["--help", "-h"])])])
  .readonly();

const listenerSettings = {
  BDP_BASE_URL: scopeUrlSchema,
  BDP_HOST: z
    .union([z.ipv4(), z.ipv6(), z.literal("localhost")])
    .default("127.0.0.1"),
  BDP_PORT: z
    .string()
    .regex(/^[0-9]{1,5}$/u)
    .transform(Number)
    .pipe(z.int().min(1).max(65535))
    .prefault("8787"),
  BDP_TOKEN: bearerTokenSchema.optional(),
  BDP_ABOUT: z.string().min(1).optional(),
};

// A setting that belongs to another mode is refused, never ignored.
const otherModesRefused = (mode: Mode) =>
  ({
    error: (issue) =>
      issue.code === "unrecognized_keys" ?
        `Refused in ${mode} mode: ${issue.keys.join(", ")}`
      : undefined,
  }) as const satisfies z.core.$ZodObjectParams;

const sqliteFile = z
  .string()
  .refine(
    (path) => path.trim().length > 0 && path !== ":memory:",
    "Expected a SQLite file path",
  );

// Each mode reads the listener settings and its own store settings.
const modeSettingsSchema = z.discriminatedUnion("mode", [
  z.strictObject(
    {
      mode: z.literal("sqlite"),
      ...listenerSettings,
      BDP_SQLITE_PATH: sqliteFile,
    },
    otherModesRefused("sqlite"),
  ),
  z.strictObject(
    {
      mode: z.literal("pglite"),
      ...listenerSettings,
      BDP_PGLITE_DIR: z
        .string()
        .refine(
          (path) => path.trim().length > 0,
          "Expected a PGlite data directory",
        ),
    },
    otherModesRefused("pglite"),
  ),
  z.strictObject(
    {
      mode: z.literal("postgres"),
      ...listenerSettings,
      BDP_POSTGRES_URL: z.url({
        protocol: /^postgres(?:ql)?$/u,
        error: "Expected a postgres:// connection URL",
      }),
    },
    otherModesRefused("postgres"),
  ),
  z.strictObject(
    {
      mode: z.literal("nicia"),
      ...listenerSettings,
      BDP_TOKEN: z
        .string({ error: "Required for Nicia mode" })
        .pipe(bearerTokenSchema),
      NICIA_API_ORIGIN: z.string().min(1),
      NICIA_BRAIN: z.string().min(1),
      NICIA_BRAIN_ID: z.string().min(1),
      NICIA_BRAIN_KEY: z.string().min(1),
      NICIA_REPLY_LOG: sqliteFile.optional(),
    },
    otherModesRefused("nicia"),
  ),
]);
const SETTING_NAMES = new Set(
  modeSettingsSchema.options.flatMap((option) =>
    Object.keys(option.shape).filter((name) => name !== "mode"),
  ),
);
const settingsSchema = modeSettingsSchema
  .refine(
    ({ BDP_HOST, BDP_TOKEN }) =>
      loopbackHosts.has(BDP_HOST) || BDP_TOKEN !== undefined,
    {
      path: ["BDP_TOKEN"],
      error: "Required for a non-loopback listener",
    },
  )
  .readonly();
type Settings = z.output<typeof settingsSchema>;

type Provider = Readonly<{ store: BdpStore; close?: () => Promise<void> }>;

// A TypeGraph store serves one versioned scope and is closed with it.
const closing = (
  store: BdpStore & Readonly<{ close: () => Promise<void> }>,
): Provider => ({ store, close: store.close });

// Reads every setting a mode could name, once, so a setting given for another
// mode is refused rather than ignored.
function readSettings(mode: Mode, env: NodeJS.ProcessEnv): Settings {
  const given = Object.entries(env).filter(([name]) => SETTING_NAMES.has(name));
  return parseSettings(settingsSchema, {
    mode,
    ...Object.fromEntries(given),
  });
}

async function openNicia(
  settings: Extract<Settings, Readonly<{ mode: "nicia" }>>,
): Promise<Provider> {
  const brain = {
    apiOrigin: settings.NICIA_API_ORIGIN,
    brain: settings.NICIA_BRAIN,
    brainId: settings.NICIA_BRAIN_ID,
    brainKey: settings.NICIA_BRAIN_KEY,
  };
  const { NICIA_REPLY_LOG: path } = settings;
  if (path === undefined) return { store: await openNiciaStore(brain) };
  const replies = await openSqliteReplies({
    path,
    brainId: brain.brainId,
  });
  try {
    const store = await openNiciaStore({ ...brain, replies });
    return { store, close: replies.close };
  } catch (cause) {
    await replies.close();
    throw cause;
  }
}

async function openProvider(settings: Settings): Promise<Provider> {
  switch (settings.mode) {
    case "sqlite": {
      const { createSqliteStore } =
        await import("./adapters/typegraph/sqlite.ts");
      return closing(
        await createSqliteStore({ path: settings.BDP_SQLITE_PATH }),
      );
    }
    case "pglite": {
      const { createPgliteStore } =
        await import("./adapters/typegraph/pglite.ts");
      return closing(
        await createPgliteStore({ dataDir: settings.BDP_PGLITE_DIR }),
      );
    }
    case "postgres": {
      const { createPostgresStore } =
        await import("./adapters/typegraph/postgres.ts");
      return closing(
        await createPostgresStore({
          connection: { connectionString: settings.BDP_POSTGRES_URL },
        }),
      );
    }
    case "nicia":
      return openNicia(settings);
    default:
      return assertNever(settings);
  }
}

async function serve(
  options: Readonly<{
    settings: Settings;
    provider: Provider;
    signal: AbortSignal;
  }>,
): Promise<void> {
  const { settings, provider, signal } = options;
  const {
    BDP_BASE_URL: baseUrl,
    BDP_PORT: port,
    BDP_HOST: host,
    BDP_TOKEN: token,
    BDP_ABOUT: about,
  } = settings;
  if (signal.aborted) return;
  const handle = createBdpHandler({
    store: provider.store,
    baseUrl,
    ...(about === undefined ? {} : { about }),
    ...(token === undefined ?
      {}
    : { authorize: authorizeBearer(digestBearer(token)) }),
  });
  const server = createNodeServer({ baseUrl: baseUrl.href, handle });
  server.once("listening", () => {
    process.stdout.write(`Serving ${baseUrl.href} on ${host} port ${port}\n`);
  });
  await guardLocal("BDP listener", async () => {
    const closed = once(server, "close");
    server.listen({ host, port, signal });
    await closed;
  });
}

async function main(): Promise<void> {
  const command = commandSchema.safeParse(process.argv.slice(2));
  if (!command.success) throw new ValidationError(usage);
  const [mode] = command.data;
  if (mode === "--help" || mode === "-h") {
    process.stdout.write(usage);
    return;
  }
  const settings = readSettings(mode, process.env);
  const stop = new AbortController();
  const shutdown = (): void => {
    stop.abort();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  try {
    const provider = await openProvider(settings);
    try {
      await serve({ settings, provider, signal: stop.signal });
    } finally {
      await provider.close?.();
    }
  } finally {
    process.off("SIGINT", shutdown);
    process.off("SIGTERM", shutdown);
  }
}

try {
  await main();
} catch (error) {
  process.stderr.write(`typegraph-bdp: ${errorMessage(error)}\n`);
  process.exitCode = 1;
}
