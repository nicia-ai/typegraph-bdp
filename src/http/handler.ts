import type { PageLimit, ResourceId } from "../contracts.ts";
import { defaultPageLimit } from "../contracts.ts";
import { changesId } from "../domain/intrinsic-lifecycle.ts";
import { isReservedId, RESERVED_IDENTITY } from "../domain/resource-id.ts";
import { type FaultReporter, reportToConsole } from "../errors.ts";
import { assertNever } from "../result.ts";
import type { BdpStore, UnversionedStore } from "../store.ts";
import { refuseBody } from "./body.ts";
import { preflight, withReplyHeaders } from "./cors.ts";
import {
  describeScope,
  scopeBase,
  type ScopeDescription,
  serveDiscovery,
} from "./discovery.ts";
import type { Cause } from "./input.ts";
import {
  readCause,
  readDeleteMode,
  readFeedControls,
  readFilter,
  readIdempotencyKey,
  readPatch,
  readPutGuards,
  readSelector,
  readSnapshotControls,
  readWriteBody,
  readWriteContext,
  readWriteGuards,
  unpinnable,
  validateQuery,
} from "./input.ts";
import { type Intrinsics, openIntrinsics } from "./intrinsics.ts";
import { withAllow } from "./methods.ts";
import { classifyRead, type Read } from "./read.ts";
import {
  serveChangePage,
  serveCreated,
  serveDelete,
  serveResource,
  serveResourcePage,
  serveWrite,
} from "./representation.ts";
import {
  invalid,
  malformed,
  missing,
  problem,
  serverFailure,
  unsupported,
} from "./responses.ts";
import type { Route } from "./route.ts";
import { localUrl, parseRoute } from "./route.ts";

// A versioned scope mints permanent IDs and may offer any primitive. An
// unversioned one serves only current state, from a store that holds no history.
export type ScopeModel =
  | Readonly<{
      revisionModel?: "versioned";
      idModel?: "permanent";
      service: Pick<BdpStore, "get"> & Partial<BdpStore>;
    }>
  | Readonly<{
      revisionModel: "unversioned";
      idModel?: "permanent" | "reusable";
      service: UnversionedStore;
    }>;

// Admits a request by answering nothing, or refuses it with the reply to send.
export type Authorize = (
  request: Request,
) => Response | undefined | Promise<Response | undefined>;

export type BdpHandlerOptions = Readonly<{
  baseUrl: string | URL;
  openapi: string;
  maxListLimit?: PageLimit;
  mintCause?: () => string;
  reportFault?: FaultReporter;
  authorize?: Authorize;
}> &
  ScopeModel;

export type BdpHandler = (request: Request) => Promise<Response>;

// Opens the HTTP face of one BDP scope. Its `sys/*` intrinsics are built, and
// stored by a store that keeps them, before the handler is returned, so every
// request meets a ready scope.
export async function openBdpHandler(
  options: BdpHandlerOptions,
): Promise<BdpHandler> {
  const scope = await openScope(options);
  return (request) => serveRequest(scope, request);
}

// Everything a request is answered from, fixed when the handler opens.
type Scope = Readonly<{
  service: ScopeModel["service"];
  // Only a versioned scope's store serves a pinned revision.
  getPinned: BdpStore["get"] | undefined;
  base: URL;
  description: ScopeDescription;
  openapi: string;
  intrinsics: Intrinsics;
  maxListLimit: PageLimit;
  authorize: Authorize | undefined;
  mintCause: () => string;
  reportFault: FaultReporter;
}>;

async function openScope(options: BdpHandlerOptions): Promise<Scope> {
  const { maxListLimit = defaultPageLimit } = options;
  const base = scopeBase(options.baseUrl);
  return {
    service: options.service,
    getPinned:
      options.revisionModel === "unversioned" ? undefined : options.service.get,
    base,
    description: describeScope({
      base,
      offersChanges: options.service.pull !== undefined,
    }),
    openapi: options.openapi,
    intrinsics: await openIntrinsics({ scope: options, base, maxListLimit }),
    maxListLimit,
    authorize: options.authorize,
    mintCause: options.mintCause ?? (() => crypto.randomUUID()),
    reportFault: options.reportFault ?? reportToConsole,
  };
}

// The cause is read before anything else, so every reply names it, a fault's
// included.
async function serveRequest(scope: Scope, request: Request): Promise<Response> {
  const cause = readCause(request.headers, scope.mintCause());
  let response: Response;
  try {
    response = await respond({ scope, request, cause });
  } catch (error) {
    scope.reportFault({ error, cause: cause.id });
    response = serverFailure(error);
  }
  return finishReply({ request, response, cause: cause.id });
}

// One request in flight: its scope, its parsed target, and its cause.
type Exchange = Readonly<{
  scope: Scope;
  request: Request;
  url: URL;
  route: Route;
  cause: string;
}>;

// Preflights carry no credentials, so they are answered before authorization.
// An authorized request with a malformed cause is refused before it is routed.
async function respond(
  input: Readonly<{ scope: Scope; request: Request; cause: Cause }>,
): Promise<Response> {
  const { scope, request, cause } = input;
  if (request.method === "OPTIONS") return preflight();
  const blocked = await scope.authorize?.(request);
  if (blocked !== undefined) return blocked;
  if (cause.kind === "refused") return cause.refusal;
  const url = new URL(request.url);
  const route = parseRoute({
    pathname: url.pathname,
    basePath: scope.base.pathname,
  });
  if (!route.ok) return route.error;
  const exchange = { scope, request, url, route: route.value, cause: cause.id };
  return withAllow(await dispatch(exchange), {
    route: route.value,
    service: scope.service,
  });
}

// HEAD runs as GET; `finishReply` drops the body.
function dispatch(exchange: Exchange): Response | Promise<Response> {
  const { method } = exchange.request;
  return method === "GET" || method === "HEAD" ?
      dispatchRead(exchange)
    : dispatchWrite(exchange);
}

async function dispatchRead(exchange: Exchange): Promise<Response> {
  const read = classifyRead(exchange);
  if (!read.ok) return read.error;
  switch (read.value.kind) {
    case "discovery":
      return serveDiscovery(exchange.scope.description);
    case "openapi":
      return new Response(exchange.scope.openapi, {
        headers: { "content-type": "application/json" },
      });
    case "list":
      return handleList(exchange);
    case "history":
      return handleRevisions(exchange, read.value.id);
    case "pull":
      return handlePull(exchange, read.value);
    case "resource":
    case "pinned":
      return handleGet(exchange, read.value);
    default:
      return assertNever(read.value);
  }
}

function dispatchWrite(exchange: Exchange): Response | Promise<Response> {
  const { request, route } = exchange;
  switch (route.kind) {
    case "root":
    case "openapi":
      return unsupported(`${request.method} is unsupported at this path`);
    case "scope-action":
      if (route.action === "create" && request.method === "POST")
        return handleCreate(exchange);
      return unsupported(
        `${route.action} is unsupported with ${request.method}`,
      );
    case "resource-action":
      return unsupported(
        `${route.action} is unsupported with ${request.method}`,
      );
    case "resource":
      switch (request.method) {
        case "PUT":
          return handlePut(exchange, route.id);
        case "PATCH":
          return handlePatch(exchange, route.id);
        case "DELETE":
          return handleDelete(exchange, route.id);
        default:
          return unsupported(`${request.method} is unsupported at this path`);
      }
    default:
      return assertNever(route);
  }
}

async function handleGet(
  exchange: Exchange,
  read: Extract<Read, { kind: "resource" | "pinned" }>,
): Promise<Response> {
  const { scope, request, url } = exchange;
  if (read.kind === "pinned" && scope.getPinned === undefined)
    return unpinnable();
  const projection = readSelector(url);
  if (!projection.ok) return projection.error;
  const holder = scope.intrinsics.holderOf(read.id);
  switch (holder.kind) {
    case "none":
      return missing();
    case "handler":
      return (
          read.kind === "pinned" && read.revision !== holder.resource.id.rev
        ) ?
          missing()
        : serveResource(holder.resource, request, projection.value);
    case "store": {
      const result =
        read.kind === "resource" || scope.getPinned === undefined ?
          await scope.service.get({ id: read.id })
        : await scope.getPinned({ id: read.id, revision: read.revision });
      return result.ok ?
          serveResource(result.value, request, projection.value)
        : problem(result.error);
    }
    default:
      return assertNever(holder);
  }
}

async function handleList(exchange: Exchange): Promise<Response> {
  const { scope, request, url } = exchange;
  if (scope.service.list === undefined)
    return unsupported("list is unsupported");
  const controls = readSnapshotControls({
    request,
    url,
    mode: "list",
    maxLimit: scope.maxListLimit,
  });
  if (!controls.ok) return controls.error;
  const projection = readSelector(url);
  if (!projection.ok) return projection.error;
  const where = readFilter(url.searchParams.get("where"));
  if (!where.ok) return where.error;
  const result = await scope.service.list({
    ...controls.value,
    ...(where.value === undefined ? {} : { where: where.value }),
  });
  return result.ok ?
      serveResourcePage(result.value, projection.value)
    : problem(result.error);
}

async function handleRevisions(
  exchange: Exchange,
  id: ResourceId,
): Promise<Response> {
  const { scope, request, url } = exchange;
  if (scope.service.revisions === undefined)
    return unsupported("revisions is unsupported");
  const controls = readSnapshotControls({
    request,
    url,
    mode: "revisions",
    maxLimit: defaultPageLimit,
  });
  if (!controls.ok) return controls.error;
  const projection = readSelector(url);
  if (!projection.ok) return projection.error;
  const holder = scope.intrinsics.holderOf(id);
  switch (holder.kind) {
    case "none":
      return missing();
    case "handler":
      // An intrinsic answered from memory has a one-revision history.
      return controls.value.after === undefined ?
          serveResourcePage(
            { items: [holder.resource], head: true },
            projection.value,
          )
        : invalid("Invalid intrinsic history cursor");
    case "store": {
      const result = await scope.service.revisions({ id, ...controls.value });
      return result.ok ?
          serveResourcePage(result.value, projection.value)
        : problem(result.error);
    }
    default:
      return assertNever(holder);
  }
}

// `GET /{channel}/-/pull`. Only the changefeed is pullable; any other existing
// resource refuses the pull, and an absent one is not found.
async function handlePull(
  exchange: Exchange,
  read: Extract<Read, { kind: "pull" }>,
): Promise<Response> {
  const { scope, request, url } = exchange;
  if (scope.service.pull === undefined)
    return unsupported("pull is unsupported");
  const { id, transport } = read;
  if (id !== changesId) {
    if (isReservedId(id)) return missing();
    const target = await scope.service.get({ id });
    return target.ok ?
        problem({ code: "channel-not-pullable" })
      : problem(target.error);
  }
  const controls = readFeedControls({
    request,
    url,
    transport,
    maxLimit: defaultPageLimit,
  });
  if (!controls.ok) return controls.error;
  const result = await scope.service.pull(controls.value);
  return result.ok ? serveChangePage(result.value) : problem(result.error);
}

async function handleCreate(exchange: Exchange): Promise<Response> {
  const { scope, request, url, cause } = exchange;
  if (scope.service.create === undefined)
    return unsupported("create is unsupported");
  const query = validateQuery(url, []);
  if (!query.ok) return query.error;
  if (request.headers.has("If-Match") || request.headers.has("If-None-Match"))
    return malformed("create does not accept revision guards");
  const context = readWriteContext(request, cause);
  if (!context.ok) return context.error;
  const idempotencyKey = readIdempotencyKey(request);
  if (!idempotencyKey.ok) return idempotencyKey.error;
  const body = await readWriteBody({ request, operation: "create" });
  if (!body.ok) return body.error;
  const { requestedId } = body.value;
  if (requestedId !== undefined && isReservedId(requestedId.value))
    return invalid("The requested identity is reserved");
  const result = await scope.service.create({
    ...body.value,
    context: {
      ...context.value,
      ...(idempotencyKey.value === undefined ?
        {}
      : { idempotencyKey: idempotencyKey.value }),
    },
  });
  return result.ok ?
      serveCreated(result.value, localUrl(scope.base, result.value.ref.id))
    : problem(result.error);
}

async function handlePut(
  exchange: Exchange,
  id: ResourceId,
): Promise<Response> {
  const { scope, request, cause } = exchange;
  if (scope.service.put === undefined) return unsupported("put is unsupported");
  const refused = refuseTarget(request, id);
  if (refused !== undefined) return refused;
  const guards = readPutGuards(exchange);
  if (!guards.ok) return guards.error;
  const context = readWriteContext(request, cause);
  if (!context.ok) return context.error;
  const body = await readWriteBody({ request, operation: "put" });
  if (!body.ok) return body.error;
  const result = await scope.service.put({
    id,
    resource: body.value.resource,
    guards: guards.value,
    context: context.value,
  });
  return result.ok ? serveWrite(result.value) : problem(result.error);
}

async function handlePatch(
  exchange: Exchange,
  id: ResourceId,
): Promise<Response> {
  const { scope, request, cause } = exchange;
  if (scope.service.patch === undefined)
    return unsupported("patch is unsupported");
  const refused = refuseTarget(request, id);
  if (refused !== undefined) return refused;
  const guards = readWriteGuards({ ...exchange, operation: "patch" });
  if (!guards.ok) return guards.error;
  const context = readWriteContext(request, cause);
  if (!context.ok) return context.error;
  const patch = await readPatch(request);
  if (!patch.ok) return patch.error;
  const result = await scope.service.patch({
    id,
    patch: patch.value,
    guards: guards.value,
    context: context.value,
  });
  return result.ok ? serveWrite(result.value) : problem(result.error);
}

async function handleDelete(
  exchange: Exchange,
  id: ResourceId,
): Promise<Response> {
  const { scope, request, url, cause } = exchange;
  if (scope.service.delete === undefined)
    return unsupported("delete is unsupported");
  const refused = refuseTarget(request, id);
  if (refused !== undefined) return refused;
  const guards = readWriteGuards({ ...exchange, operation: "delete" });
  if (!guards.ok) return guards.error;
  const context = readWriteContext(request, cause);
  if (!context.ok) return context.error;
  const bodiless = await refuseBody(request, "DELETE cannot carry a body");
  if (!bodiless.ok) return bodiless.error;
  const mode = readDeleteMode(url);
  if (!mode.ok) return mode.error;
  const result = await scope.service.delete({
    id,
    guards: guards.value,
    context: context.value,
    mode: mode.value,
  });
  return result.ok ? serveDelete(result.value) : problem(result.error);
}

// Refusals shared by every targeted write, checked before its guards and body.
function refuseTarget(request: Request, id: ResourceId): Response | undefined {
  if (isReservedId(id)) return invalid(RESERVED_IDENTITY);
  if (request.headers.has("Idempotency-Key"))
    return malformed("Idempotency-Key applies only to create");
  return undefined;
}

async function finishReply(
  input: Readonly<{ request: Request; response: Response; cause: string }>,
): Promise<Response> {
  const { request, response, cause } = input;
  const headers = withReplyHeaders(new Headers(response.headers), cause);
  if (request.method !== "HEAD")
    return new Response(response.body, { status: response.status, headers });
  await response.body?.cancel();
  return new Response(null, { status: response.status, headers });
}
