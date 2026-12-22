import { DurableObject } from "cloudflare:workers";
import { z } from "zod";

import { openDurableScope } from "./durable-scope.ts";
import { reportToConsole } from "./errors.ts";
import type { Access } from "./http/authentication.ts";
import { bearerTokenSchema, digestBearer } from "./http/bearer.ts";
import { preflight } from "./http/cors.ts";
import { scopeUrlSchema } from "./http/discovery.ts";
import type { BdpHandler } from "./http/handler.ts";
import { unavailable } from "./http/responses.ts";
import { parseSettings } from "./parsing.ts";
import { serveWorker, workerReply } from "./worker-shell.ts";

// The one Durable Object that holds this deployment's scope.
const SCOPE_OBJECT_NAME = "scope";

type ScopeSettings = Readonly<{
  baseUrl: URL;
  about?: string;
  access: Access;
}>;

// The deployment's settings, read from its vars and secrets. BDP_TOKEN is the
// secret of a bearer-token scope and is refused on an unauthenticated one.
const scopeSettingsSchema = z
  .discriminatedUnion("BDP_AUTHENTICATION", [
    z.object({
      BDP_SERVICE_URL: scopeUrlSchema,
      BDP_ABOUT: z.string().min(1).optional(),
      BDP_AUTHENTICATION: z.literal("unauthenticated"),
      BDP_TOKEN: z
        .never({ error: "Refused when BDP_AUTHENTICATION is unauthenticated" })
        .optional(),
    }),
    z.object({
      BDP_SERVICE_URL: scopeUrlSchema,
      BDP_ABOUT: z.string().min(1).optional(),
      BDP_AUTHENTICATION: z.literal("bearer-token"),
      BDP_TOKEN: bearerTokenSchema,
    }),
  ])
  .transform((settings): ScopeSettings => ({
    baseUrl: settings.BDP_SERVICE_URL,
    ...(settings.BDP_ABOUT === undefined ? {} : { about: settings.BDP_ABOUT }),
    access:
      settings.BDP_AUTHENTICATION === "bearer-token" ?
        {
          authentication: settings.BDP_AUTHENTICATION,
          tokenDigest: digestBearer(settings.BDP_TOKEN),
        }
      : { authentication: settings.BDP_AUTHENTICATION },
  }));

// The deployment's single scope, served at BDP_SERVICE_URL. Settings it cannot
// honor are a fault, answered 500 on every request. A scope that fails to open
// is reported, answered 503 to every request awaiting that open, and opened
// again by the next request; a preflight never waits on the scope.
export class BdpScope extends DurableObject<Env> {
  #handler: Promise<BdpHandler | undefined> | undefined;

  #open(cause: string): Promise<BdpHandler | undefined> {
    const settings = parseSettings(scopeSettingsSchema, this.env);
    return openDurableScope({ storage: this.ctx.storage, ...settings }).catch(
      (error: unknown) => {
        reportToConsole({ error, cause });
        this.#handler = undefined;
        return undefined;
      },
    );
  }

  override async fetch(request: Request): Promise<Response> {
    if (request.method === "OPTIONS") return workerReply(preflight());
    this.#handler ??= this.#open(crypto.randomUUID());
    const handle = await this.#handler;
    return handle === undefined ? workerReply(unavailable()) : handle(request);
  }
}

export default {
  fetch: (request, env) =>
    serveWorker(request, (served) =>
      env.BDP_SCOPE.getByName(SCOPE_OBJECT_NAME).fetch(served),
    ),
} satisfies ExportedHandler<Env>;
