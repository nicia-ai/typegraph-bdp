import type { Resource, ResourceId } from "../contracts.ts";
import { deleteResultSchema, LIMITS, resourceRefSchema } from "../contracts.ts";
import { isReservedId, RESERVED_IDENTITY } from "../domain/resource-id.ts";
import { reportToConsole } from "../errors.ts";
import { assertNever, err } from "../result.ts";
import type { PutGuards, WriteContext } from "../store.ts";
import { preflight, withCrossOriginHeaders } from "./cors.ts";
import type { BdpHandlerOptions } from "./discovery.ts";
import {
  baseConditions,
  buildDiscovery,
  capabilitiesId,
  changesId,
} from "./discovery.ts";
import type { Cause, Input } from "./input.ts";
import {
  readCause,
  readDeleteMode,
  readFilter,
  readGetOptions,
  readIdempotencyKey,
  readPageControls,
  readPatch,
  readPutGuards,
  readSelector,
  readWriteBody,
  readWriteContext,
  readWriteGuards,
  validateQuery,
} from "./input.ts";
import {
  serveChangePage,
  serveMutation,
  serveRef,
  serveResource,
  serveResourcePage,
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
import { readTransport } from "./transport.ts";

type Handler = (request: Request) => Promise<Response>;

export type { BdpHandlerOptions } from "./discovery.ts";

type DispatchInput = Readonly<{
  request: Request;
  url: URL;
  cause: string;
  route: Route;
}>;

export function createBdpHandler(options: BdpHandlerOptions): Handler {
  const {
    service,
    openapi,
    revisionModel = "versioned",
    listConditions = baseConditions,
    maxListLimit = LIMITS.pageMaximum,
    reportFault = reportToConsole,
  } = options;
  const { base, caps, channel, descriptor, link } = buildDiscovery(options);
  const descriptorBody = JSON.stringify(descriptor);
  // A versioned store that accepts the intrinsic resources keeps them and their
  // history; otherwise this handler answers for them from memory.
  const storeKeepsIntrinsics =
    service.configureIntrinsics !== undefined && revisionModel === "versioned";
  const intrinsicAt = (id: ResourceId): Promise<Resource> | undefined =>
    id === capabilitiesId ? caps
    : id === changesId ? channel
    : undefined;
  // Reserved identities the store does not hold.
  const answeredHere = (id: ResourceId): boolean =>
    isReservedId(id) &&
    !(storeKeepsIntrinsics && (id === capabilitiesId || id === changesId));

  let activation: Promise<void> | undefined;
  function activateIntrinsics(): Promise<void> | undefined {
    const configure = service.configureIntrinsics;
    if (!storeKeepsIntrinsics || configure === undefined) return undefined;
    activation ??= Promise.all(channel === undefined ? [caps] : [caps, channel])
      .then((resources) => configure(resources))
      .catch((error: unknown) => {
        activation = undefined;
        throw error;
      });
    return activation;
  }

  async function handlePull(
    input: DispatchInput,
    id: ResourceId,
    transport: ReturnType<typeof readTransport>,
  ): Promise<Response> {
    if (service.pull === undefined) return unsupported("pull is unsupported");
    if (id !== changesId) {
      if (isReservedId(id)) return missing();
      const target = await service.get({ id });
      return target.ok ?
          problem({ code: "channel-not-pullable" })
        : problem(target.error);
    }
    const controls = readPageControls({
      request: input.request,
      url: input.url,
      mode: "pull",
      transport,
      maxLimit: LIMITS.pageMaximum,
    });
    if (!controls.ok) return controls.error;
    const result = await service.pull(controls.value);
    return result.ok ? serveChangePage(result.value) : problem(result.error);
  }

  async function handleGet(
    input: DispatchInput,
    id: ResourceId,
  ): Promise<Response> {
    const transport = readTransport(input.request, input.url);
    if (!transport.ok) return transport.error;
    // A page `format` header selects the representation get already returns.
    // Only a streamed transport or a pull query control turns the read into a pull.
    const pullQuery = [
      "after",
      "from",
      "limit",
      "format",
      "filter",
      "where",
    ].some((name) => input.url.searchParams.has(name));
    if (
      id !== capabilitiesId &&
      (transport.value !== "page" ||
        pullQuery ||
        (id === changesId && !input.url.searchParams.has("revision")))
    ) {
      return handlePull(input, id, transport);
    }
    if (transport.value !== "page")
      return invalid("Only JSON is offered for this resource");
    const query = readGetOptions(input.url, revisionModel);
    if (!query.ok) return query.error;
    const projection = readSelector(input.url);
    if (!projection.ok) return projection.error;
    if (answeredHere(id)) {
      const intrinsic = intrinsicAt(id);
      if (intrinsic === undefined) return missing();
      const resource = await intrinsic;
      if (
        query.value.revision !== undefined &&
        query.value.revision !== resource.id.rev
      )
        return missing();
      return serveResource(resource, input.request, projection.value);
    }
    const result = await service.get({ id, ...query.value });
    return result.ok ?
        serveResource(result.value, input.request, projection.value)
      : problem(result.error);
  }

  async function handleList(input: DispatchInput): Promise<Response> {
    if (service.list === undefined) return unsupported("list is unsupported");
    const controls = readPageControls({
      request: input.request,
      url: input.url,
      mode: "list",
      maxLimit: maxListLimit,
    });
    if (!controls.ok) return controls.error;
    const projection = readSelector(input.url);
    if (!projection.ok) return projection.error;
    const where = readFilter(input.url.searchParams.get("where"));
    if (!where.ok) return where.error;
    if (
      where.value?.some(
        (condition) => !listConditions.includes(condition.kind),
      ) === true
    ) {
      return invalid("The filter condition is unsupported");
    }
    const result = await service.list({
      ...controls.value,
      limit: controls.value.limit ?? maxListLimit,
      ...(where.value === undefined ? {} : { where: where.value }),
    });
    return result.ok ?
        serveResourcePage(result.value, projection.value)
      : problem(result.error);
  }

  async function handleRevisions(
    input: DispatchInput,
    id: ResourceId,
  ): Promise<Response> {
    if (service.revisions === undefined || revisionModel === "unversioned")
      return unsupported("revisions is unsupported");
    const controls = readPageControls({
      request: input.request,
      url: input.url,
      mode: "revisions",
      maxLimit: LIMITS.pageMaximum,
    });
    if (!controls.ok) return controls.error;
    const projection = readSelector(input.url);
    if (!projection.ok) return projection.error;
    if (answeredHere(id)) {
      const intrinsic = intrinsicAt(id);
      if (intrinsic === undefined) return missing();
      if (controls.value.after !== undefined)
        return invalid("Invalid intrinsic history cursor");
      return serveResourcePage(
        { items: [await intrinsic], head: true },
        projection.value,
      );
    }
    const result = await service.revisions({ id, ...controls.value });
    return result.ok ?
        serveResourcePage(result.value, projection.value)
      : problem(result.error);
  }

  async function handleCreate(input: DispatchInput): Promise<Response> {
    if (service.create === undefined)
      return unsupported("create is unsupported");
    const query = validateQuery(input.url, []);
    if (!query.ok) return query.error;
    if (
      input.request.headers.has("If-Match") ||
      input.request.headers.has("If-None-Match")
    ) {
      return malformed("create does not accept revision guards");
    }
    const context = readWriteContext(input.request, input.cause);
    if (!context.ok) return context.error;
    const idempotencyKey = readIdempotencyKey(input.request);
    if (!idempotencyKey.ok) return idempotencyKey.error;
    const body = await readWriteBody({
      request: input.request,
      operation: "create",
    });
    if (!body.ok) return body.error;
    const { requestedId } = body.value;
    if (requestedId !== undefined && isReservedId(requestedId.value)) {
      return invalid("The requested identity is reserved");
    }
    const result = await service.create({
      ...body.value,
      context: {
        ...context.value,
        ...(idempotencyKey.value === undefined ?
          {}
        : { idempotencyKey: idempotencyKey.value }),
      },
    });
    return result.ok ?
        serveMutation({
          schema: resourceRefSchema,
          result: result.value,
          etag: result.value.value.rev,
          location: localUrl(base, result.value.value.id),
        })
      : problem(result.error);
  }

  // Refusals shared by every targeted write, checked before its guards and body.
  function refuseTarget(
    input: DispatchInput,
    id: ResourceId,
  ): Response | undefined {
    if (isReservedId(id)) return invalid(RESERVED_IDENTITY);
    if (input.request.headers.has("Idempotency-Key"))
      return malformed("Idempotency-Key applies only to create");
    return undefined;
  }

  function readTargetContext(
    input: DispatchInput,
    guards: PutGuards,
  ): Input<WriteContext> {
    if (guards.expect?.kind === "revision" && revisionModel === "unversioned")
      return err(invalid("If-Match requires a versioned scope"));
    return readWriteContext(input.request, input.cause);
  }

  async function handlePut(
    input: DispatchInput,
    id: ResourceId,
  ): Promise<Response> {
    if (service.put === undefined) return unsupported("put is unsupported");
    const refused = refuseTarget(input, id);
    if (refused !== undefined) return refused;
    const guards = readPutGuards(input);
    if (!guards.ok) return guards.error;
    const context = readTargetContext(input, guards.value);
    if (!context.ok) return context.error;
    const body = await readWriteBody({
      request: input.request,
      operation: "put",
    });
    if (!body.ok) return body.error;
    const result = await service.put({
      id,
      resource: body.value.resource,
      guards: guards.value,
      context: context.value,
    });
    return result.ok ? serveRef(result.value) : problem(result.error);
  }

  async function handlePatch(
    input: DispatchInput,
    id: ResourceId,
  ): Promise<Response> {
    if (service.patch === undefined) return unsupported("patch is unsupported");
    const refused = refuseTarget(input, id);
    if (refused !== undefined) return refused;
    const guards = readWriteGuards({ ...input, operation: "patch" });
    if (!guards.ok) return guards.error;
    const context = readTargetContext(input, guards.value);
    if (!context.ok) return context.error;
    const patch = await readPatch(input.request);
    if (!patch.ok) return patch.error;
    const result = await service.patch({
      id,
      patch: patch.value,
      guards: guards.value,
      context: context.value,
    });
    return result.ok ? serveRef(result.value) : problem(result.error);
  }

  async function handleDelete(
    input: DispatchInput,
    id: ResourceId,
  ): Promise<Response> {
    if (service.delete === undefined)
      return unsupported("delete is unsupported");
    const refused = refuseTarget(input, id);
    if (refused !== undefined) return refused;
    const guards = readWriteGuards({ ...input, operation: "delete" });
    if (!guards.ok) return guards.error;
    const context = readTargetContext(input, guards.value);
    if (!context.ok) return context.error;
    const { request, url } = input;
    if (request.body !== null && (await request.text()).length > 0)
      return malformed("DELETE cannot carry a body");
    const mode = readDeleteMode(url);
    if (!mode.ok) return mode.error;
    const result = await service.delete({
      id,
      guards: guards.value,
      context: context.value,
      mode: mode.value,
    });
    return result.ok ?
        serveMutation({
          schema: deleteResultSchema,
          result: result.value,
          etag: result.value.value.rev,
        })
      : problem(result.error);
  }

  function dispatch(input: DispatchInput): Response | Promise<Response> {
    const { request, route, url } = input;
    // HEAD runs as GET; the caller drops the body from the reply.
    const method = request.method === "HEAD" ? "GET" : request.method;
    switch (route.kind) {
      case "root":
      case "openapi": {
        if (method !== "GET")
          return unsupported(`${request.method} is unsupported at this path`);
        const query = validateQuery(url, []);
        if (!query.ok) return query.error;
        return route.kind === "root" ?
            new Response(descriptorBody, {
              headers: { "content-type": "application/json", link },
            })
          : new Response(openapi, {
              headers: { "content-type": "application/json" },
            });
      }
      case "scope-action":
        if (route.action === "list" && method === "GET")
          return handleList(input);
        if (route.action === "create" && method === "POST")
          return handleCreate(input);
        return unsupported(
          `${route.action} is unsupported with ${request.method}`,
        );
      case "resource-action":
        if (route.action === "revisions" && method === "GET")
          return handleRevisions(input, route.id);
        return unsupported(
          `${route.action} is unsupported with ${request.method}`,
        );
      case "resource":
        switch (method) {
          case "GET":
            return handleGet(input, route.id);
          case "PUT":
            return handlePut(input, route.id);
          case "PATCH":
            return handlePatch(input, route.id);
          case "DELETE":
            return handleDelete(input, route.id);
          default:
            return unsupported(`${request.method} is unsupported at this path`);
        }
      default:
        return assertNever(route);
    }
  }

  async function respond(request: Request, cause: Cause): Promise<Response> {
    if (request.method === "OPTIONS") return preflight();
    const blocked = await options.authorize?.(request);
    if (blocked !== undefined) return blocked;
    if (cause.refusal !== undefined) return cause.refusal;
    const url = new URL(request.url);
    const route = parseRoute({
      pathname: url.pathname,
      basePath: base.pathname,
    });
    if (!route.ok) return route.error;
    await activateIntrinsics();
    return dispatch({ request, url, route: route.value, cause: cause.id });
  }

  return async (request) => {
    const cause = readCause(
      request.headers,
      options.mintCause?.() ?? crypto.randomUUID(),
    );
    let response: Response;
    try {
      response = await respond(request, cause);
    } catch (error) {
      reportFault({ error, cause: cause.id });
      response = serverFailure(error);
    }
    const headers = withCrossOriginHeaders(new Headers(response.headers));
    headers.set("BDP-Cause", cause.id);
    if (request.method !== "HEAD")
      return new Response(response.body, { status: response.status, headers });
    await response.body?.cancel();
    return new Response(null, { status: response.status, headers });
  };
}
