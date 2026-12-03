#!/usr/bin/env node
import { createHash, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";

import { z } from "zod";

import { createNiciaRecordService } from "./adapters/nicia.ts";
import { errorMessage, guardLocal, ValidationError } from "./errors.ts";
import { scopeUrlSchema } from "./http/discovery.ts";
import { type BdpHandlerOptions, createBdpHandler } from "./http/handler.ts";
import { problem } from "./http/responses.ts";
import { createNodeServer } from "./node-server.ts";
import { describeIssues } from "./parsing.ts";

const usage = `Usage: typegraph-bdp <sqlite|pglite|postgres|nicia>

Every mode requires BDP_BASE_URL. The listener defaults to 127.0.0.1:8787
and can be configured with BDP_HOST and BDP_PORT. BDP_TOKEN protects
all routes and is required for Nicia or a non-loopback listener.

sqlite:   BDP_SQLITE_PATH
pglite:   BDP_PGLITE_DIR
postgres: BDP_POSTGRES_URL
nicia:    NICIA_API_ORIGIN, NICIA_BRAIN, NICIA_BRAIN_ID, NICIA_BRAIN_KEY
`;

const loopbackHosts = new Set(["localhost", "127.0.0.1", "::1"]);
const modeSchema = z.enum(["sqlite", "pglite", "postgres", "nicia"]);
type Mode = z.infer<typeof modeSchema>;
const commandSchema = z
  .tuple([z.union([modeSchema, z.enum(["--help", "-h"])])])
  .readonly();
const listenerSchema = z
  .strictObject({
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
    BDP_TOKEN: z
      .string()
      .regex(/^[A-Za-z0-9._~+/-]+=*$/u)
      .optional(),
  })
  .refine(
    ({ BDP_HOST, BDP_TOKEN }) =>
      loopbackHosts.has(BDP_HOST) || BDP_TOKEN !== undefined,
    {
      path: ["BDP_TOKEN"],
      error: "Required for a non-loopback listener",
    },
  )
  .readonly();
const sqliteSchema = z
  .strictObject({
    BDP_SQLITE_PATH: z
      .string()
      .refine(
        (path) => path.trim().length > 0 && path !== ":memory:",
        "Expected a SQLite file path",
      ),
  })
  .readonly();
const pgliteSchema = z
  .strictObject({
    BDP_PGLITE_DIR: z
      .string()
      .refine(
        (path) => path.trim().length > 0,
        "Expected a PGlite data directory",
      ),
  })
  .readonly();
const postgresSchema = z
  .strictObject({
    BDP_POSTGRES_URL: z.url({
      protocol: /^postgres(?:ql)?$/u,
      error: "Expected a postgres:// connection URL",
    }),
  })
  .readonly();
const niciaSchema = z
  .strictObject({
    NICIA_API_ORIGIN: z.string().min(1),
    NICIA_BRAIN: z.string().min(1),
    NICIA_BRAIN_ID: z.string().min(1),
    NICIA_BRAIN_KEY: z.string().min(1),
    BDP_TOKEN: z.string({ error: "Required for Nicia mode" }),
  })
  .readonly();

type Listener = z.output<typeof listenerSchema>;
type Provider = Readonly<{
  scope: Pick<BdpHandlerOptions, "service"> &
    (
      | Readonly<{ revisionModel: "versioned" }>
      | Readonly<{ revisionModel: "unversioned"; idModel: "reusable" }>
    );
  close?: () => Promise<void>;
}>;

function config<S extends z.ZodType>(schema: S, input: unknown): z.output<S> {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new ValidationError(describeIssues(parsed.error));
  return parsed.data;
}

async function openProvider(mode: Mode, listener: Listener): Promise<Provider> {
  if (mode === "sqlite") {
    const { BDP_SQLITE_PATH } = config(sqliteSchema, {
      BDP_SQLITE_PATH: process.env["BDP_SQLITE_PATH"],
    });
    const { createSqliteStore } =
      await import("./adapters/typegraph/sqlite.ts");
    const service = await createSqliteStore({ path: BDP_SQLITE_PATH });
    return {
      scope: { service, revisionModel: "versioned" },
      close: service.close,
    };
  }
  if (mode === "pglite") {
    const { BDP_PGLITE_DIR } = config(pgliteSchema, {
      BDP_PGLITE_DIR: process.env["BDP_PGLITE_DIR"],
    });
    const { createPgliteStore } =
      await import("./adapters/typegraph/pglite.ts");
    const service = await createPgliteStore({ dataDir: BDP_PGLITE_DIR });
    return {
      scope: { service, revisionModel: "versioned" },
      close: service.close,
    };
  }
  if (mode === "postgres") {
    const { BDP_POSTGRES_URL } = config(postgresSchema, {
      BDP_POSTGRES_URL: process.env["BDP_POSTGRES_URL"],
    });
    const { createPostgresStore } =
      await import("./adapters/typegraph/postgres.ts");
    const service = await createPostgresStore({
      connection: { connectionString: BDP_POSTGRES_URL },
    });
    return {
      scope: { service, revisionModel: "versioned" },
      close: service.close,
    };
  }
  const env = config(niciaSchema, {
    NICIA_API_ORIGIN: process.env["NICIA_API_ORIGIN"],
    NICIA_BRAIN: process.env["NICIA_BRAIN"],
    NICIA_BRAIN_ID: process.env["NICIA_BRAIN_ID"],
    NICIA_BRAIN_KEY: process.env["NICIA_BRAIN_KEY"],
    BDP_TOKEN: listener.BDP_TOKEN,
  });
  const service = createNiciaRecordService({
    apiOrigin: env.NICIA_API_ORIGIN,
    brain: env.NICIA_BRAIN,
    brainKey: env.NICIA_BRAIN_KEY,
  });
  await service.verifyIdentity(env.NICIA_BRAIN_ID);
  return {
    scope: { service, revisionModel: "unversioned", idModel: "reusable" },
  };
}

function authorizeBearer(
  token: string,
): NonNullable<BdpHandlerOptions["authorize"]> {
  const digest = (value: string): Buffer =>
    createHash("sha256").update(value).digest();
  const expected = digest(token);
  return (request) => {
    const bearer = /^Bearer (\S+)$/iu.exec(
      request.headers.get("authorization") ?? "",
    )?.[1];
    if (bearer !== undefined && timingSafeEqual(digest(bearer), expected))
      return undefined;
    const response = problem({ code: "unauthenticated" });
    response.headers.set("www-authenticate", "Bearer");
    return response;
  };
}

async function serve(
  options: Readonly<{
    listener: Listener;
    provider: Provider;
    openapi: string;
    signal: AbortSignal;
  }>,
): Promise<void> {
  const { listener, provider, openapi, signal } = options;
  const {
    BDP_BASE_URL: baseUrl,
    BDP_PORT: port,
    BDP_HOST: host,
    BDP_TOKEN: token,
  } = listener;
  if (signal.aborted) return;
  const handle = createBdpHandler({
    ...provider.scope,
    baseUrl,
    openapi,
    ...(token === undefined ? {} : { authorize: authorizeBearer(token) }),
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
  const listener = config(listenerSchema, {
    BDP_BASE_URL: process.env["BDP_BASE_URL"],
    BDP_PORT: process.env["BDP_PORT"],
    BDP_HOST: process.env["BDP_HOST"],
    BDP_TOKEN: process.env["BDP_TOKEN"],
  });
  const stop = new AbortController();
  const shutdown = (): void => {
    stop.abort();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  try {
    const openapi = await guardLocal("BDP OpenAPI catalog", () =>
      readFile(
        new URL("../conformance/upstream/core.openapi.json", import.meta.url),
        "utf8",
      ),
    );
    if (stop.signal.aborted) return;
    const provider = await openProvider(mode, listener);
    try {
      await serve({ listener, provider, openapi, signal: stop.signal });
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
