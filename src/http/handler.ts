import { type Fault, PROTOCOL_VERSION } from "../contracts.ts";
import { type FaultReporter, reportToConsole } from "../errors.ts";
import { assertNever, ok, type Result } from "../result.ts";
import type { BdpStore } from "../store.ts";
import { serveCall } from "./calls.ts";
import { serveCollection } from "./collections.ts";
import { preflight, withReplyHeaders } from "./cors.ts";
import { scopeBase, serveCapabilities, serveRoot } from "./discovery.ts";
import {
  type Answer,
  type Authorize,
  type Exchange,
  type Intake,
  type Scope,
  withNamedFormat,
} from "./exchange.ts";
import {
  readMetadata,
  readVersion,
  refuseImportKey,
  VERSION_HEADER,
} from "./metadata.ts";
import { continuePages } from "./pages.ts";
import { readPairs } from "./query.ts";
import { serveResource } from "./reads.ts";
import { refusal, serverFailure, wrongMethod } from "./responses.ts";
import { parseRoute, type Route } from "./route.ts";
import { openSnapshots } from "./snapshots.ts";
import { continueImport, serveImport } from "./transfer.ts";

export type BdpHandlerOptions = Readonly<{
  store: BdpStore;
  baseUrl: string | URL;
  // Markdown that says what the scope is for, shown to anyone.
  about?: string;
  // Admits callers by their Bearer token. Without it the scope is open.
  authorize?: Authorize;
  reportFault?: FaultReporter;
}>;

export type BdpHandler = (request: Request) => Promise<Response>;

// The HTTP face of one BDP scope.
export function createBdpHandler(options: BdpHandlerOptions): BdpHandler {
  const scope: Scope = {
    store: options.store,
    base: scopeBase(options.baseUrl),
    about: options.about,
    authorize: options.authorize,
    reportFault: options.reportFault ?? reportToConsole,
    snapshots: openSnapshots(),
  };
  return async (request) =>
    finishReply(scope, request, await respond(scope, request));
}

type FixedRoute = Exclude<Route, Readonly<{ kind: "call" }>>;

const methodsAt = ({ kind }: FixedRoute): ReadonlyArray<string> =>
  kind === "import" || kind === "imports" ? ["POST"] : ["GET", "HEAD"];

async function respond(scope: Scope, request: Request): Promise<Response> {
  // Preflights carry no credentials, so they are answered before anything else.
  if (request.method === "OPTIONS") return preflight();
  const cause = crypto.randomUUID();
  const url = new URL(request.url);
  const route = parseRoute({
    pathname: url.pathname,
    basePath: scope.base.pathname,
  });
  const version = readVersion(request, route.ok ? route.value : undefined);
  if (!version.ok) return refusal(version.error);
  const response = await answer({ scope, request, url, cause }, route).catch(
    (error: unknown) => {
      scope.reportFault({ error, cause });
      return serverFailure(error);
    },
  );
  response.headers.set(VERSION_HEADER, PROTOCOL_VERSION);
  return response;
}

// Discovery at the root answers anyone. Everything else learns nothing until it
// is admitted.
async function answer(
  intake: Intake,
  route: Result<Route, Fault>,
): Promise<Response> {
  const { scope, request } = intake;
  if (!(route.ok && route.value.kind === "root")) {
    const blocked = await scope.authorize?.(request);
    if (blocked !== undefined) return new Response(blocked.body, blocked);
  }
  if (!route.ok) return refusal(route.error);
  if (route.value.kind === "call")
    return replyTo(await serveCall(intake, route.value.id));
  const methods = methodsAt(route.value);
  if (!methods.includes(request.method))
    return wrongMethod(["OPTIONS", ...methods]);
  const exchange = openExchange(intake, route.value);
  return replyTo(
    exchange.ok ? await dispatch(exchange.value, route.value) : exchange,
  );
}

const replyTo = (served: Answer): Response =>
  served.ok ? served.value : refusal(served.error);

function openExchange(
  intake: Intake,
  { kind }: FixedRoute,
): Result<Exchange, Fault> {
  const { request, url } = intake;
  if (kind !== "import") {
    const refused = refuseImportKey(request);
    if (!refused.ok) return refused;
  }
  const metadata = readMetadata(request);
  if (!metadata.ok) return metadata;
  const pairs = readPairs(url.search, "literal");
  if (!pairs.ok) return pairs;
  if (request.method === "POST")
    return ok({
      ...intake,
      query: pairs.value,
      preference: { accept: request.headers.get("accept") },
    });
  return withNamedFormat(intake, pairs.value);
}

// HEAD runs as GET; `finishReply` drops the body.
function dispatch(
  exchange: Exchange,
  route: FixedRoute,
): Answer | Promise<Answer> {
  switch (route.kind) {
    case "root":
      return serveRoot(exchange);
    case "capabilities":
      return serveCapabilities(exchange);
    case "show":
      return serveResource(exchange, route.id);
    case "types":
    case "operations":
    case "list":
    case "revisions":
    case "changes":
    case "export":
      return serveCollection(exchange, route);
    case "pages":
      return continuePages(exchange, route.token);
    case "import":
      return serveImport(exchange);
    case "imports":
      return continueImport(exchange, route.token);
    default:
      return assertNever(route);
  }
}

// A successful read may be kept, and is checked again each time it is used.
// What an authenticating scope answers may depend on the caller, so no shared
// cache may keep it at all.
async function finishReply(
  scope: Scope,
  request: Request,
  response: Response,
): Promise<Response> {
  const headers = withReplyHeaders(new Headers(response.headers));
  if (!headers.has("cache-control"))
    headers.set(
      "cache-control",
      scope.authorize === undefined ? "no-cache" : "private, no-cache",
    );
  const { status } = response;
  if (request.method !== "HEAD")
    return new Response(response.body, { status, headers });
  await response.body?.cancel();
  return new Response(null, { status, headers });
}
