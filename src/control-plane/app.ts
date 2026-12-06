import { type Context, Hono, type MiddlewareHandler } from "hono";

import { HTTP_STATUS } from "../contracts.ts";
import { authorizeBearer, type BearerToken } from "../http/bearer.ts";
import { preflight } from "../http/cors.ts";
import type { Cause } from "../http/input.ts";
import { missing, unavailable, unsupported } from "../http/responses.ts";
import { assertNever, requireDefined } from "../result.ts";
import { causeOf, faultReply, workerReply } from "../worker-shell.ts";
import { grantStoreAccess, readStoreRequest } from "./store-access.ts";

export type ControlPlaneSettings = Readonly<{
  serviceUrl: URL;
  token: BearerToken;
}>;

type ControlPlane = { Bindings: Env; Variables: { cause: Cause } };
export type ControlPlaneApp = Hono<ControlPlane>;

// The IDs the control plane mints, as `crypto.randomUUID` spells them.
const STORE_ID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

// Every route pattern starts with a slash, so a path without one matches only
// the catch-all middleware, which reads the cause the not-found reply carries.
const OUTSIDE_SERVICE = "outside-the-service";

// Routes match the request's path below the service URL's own, so the service
// path, however it is spelled, never becomes part of a route pattern.
function pathBelow(serviceUrl: URL): (request: Request) => string {
  const base = serviceUrl.pathname;
  return (request) => {
    const { pathname } = new URL(request.url);
    return pathname.startsWith(base) ?
        `/${pathname.slice(base.length)}`
      : OUTSIDE_SERVICE;
  };
}

// The object of the store a route names.
const storeOf = (c: Context<ControlPlane>) =>
  c.env.BDP_STORES.getByName(
    requireDefined(c.req.param("store"), "Store route without a store ID"),
  );

// The control plane lives at `<service URL>stores`, authorized by the service
// token. Each store's BDP endpoint is `<service URL><store ID>/`, passed through
// untouched to the store's object, which admits requests by its own access and
// answers them with their cause.
export function createControlPlane(
  settings: ControlPlaneSettings,
): ControlPlaneApp {
  const authorize = authorizeBearer(settings.token);
  const app = new Hono<ControlPlane>({
    getPath: pathBelow(settings.serviceUrl),
  });

  app.use(async (c, next) => {
    c.set("cause", causeOf(c.req.raw));
    await next();
  });

  // In the BDP handler's order: preflights carry no credentials, so they are
  // answered first, then the request is authorized, then its cause is checked.
  const controlRequests: MiddlewareHandler<ControlPlane> = async (c, next) => {
    const cause = c.get("cause");
    if (c.req.method === "OPTIONS") {
      c.res = workerReply(preflight(), cause.id);
      return;
    }
    const refusal =
      (await authorize(c.req.raw)) ??
      (cause.kind === "refused" ? cause.refusal : undefined);
    if (refusal !== undefined) {
      c.res = workerReply(refusal, cause.id);
      return;
    }
    await next();
    workerReply(c.res, cause.id);
  };
  app.use("/stores/*", controlRequests);

  // Creates a store with the authentication the request names. The token of a
  // bearer-token store appears in this reply and nowhere else. A store that
  // fails to open is erased, so the creator retries with a fresh one.
  app.post("/stores", async (c) => {
    const input = await readStoreRequest(c.req.raw);
    if (!input.ok) return input.error;
    const { authentication } = input.value;
    const { access, credentials } = grantStoreAccess(authentication);
    const id = crypto.randomUUID();
    const endpoint = new URL(`${id}/`, settings.serviceUrl).href;
    const creation = await c.env.BDP_STORES.getByName(id).create(
      { endpoint, access },
      c.get("cause").id,
    );
    switch (creation) {
      case "created":
        return Response.json(
          { id, endpoint, authentication, ...credentials },
          {
            status: HTTP_STATUS.CREATED,
            headers: { location: endpoint, "cache-control": "no-store" },
          },
        );
      case "unavailable":
        return unavailable();
      default:
        return assertNever(creation);
    }
  });
  app.all("/stores", (c) =>
    unsupported(`${c.req.method} is unsupported at the store collection`, [
      "OPTIONS",
      "POST",
    ]),
  );

  // Deletes a store and everything in it.
  app.delete(`/stores/:store{${STORE_ID}}`, async (c) => {
    const deletion = await storeOf(c).destroy(c.get("cause").id);
    switch (deletion) {
      case "deleted":
        return new Response(null, { status: HTTP_STATUS.NO_CONTENT });
      case "missing":
        return missing();
      default:
        return assertNever(deletion);
    }
  });
  app.all(`/stores/:store{${STORE_ID}}`, (c) =>
    unsupported(`${c.req.method} is unsupported at a store`, [
      "OPTIONS",
      "DELETE",
    ]),
  );

  app.all(`/:store{${STORE_ID}}/*`, (c) => storeOf(c).fetch(c.req.raw));

  app.notFound((c) => {
    const cause = c.get("cause");
    return workerReply(
      cause.kind === "refused" ? cause.refusal : missing(),
      cause.id,
    );
  });
  app.onError((error, c) => faultReply({ error, cause: c.get("cause").id }));
  return app;
}
