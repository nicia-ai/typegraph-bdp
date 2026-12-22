import type { Fault } from "../contracts.ts";
import { type FaultReporter, reportToConsole } from "../errors.ts";
import { assertNever, ok, type Result } from "../result.ts";
import type { BdpStore } from "../store.ts";
import { serveCall } from "./calls.ts";
import { serveChanges } from "./changes.ts";
import { preflight, withReplyHeaders } from "./cors.ts";
import {
  scopeBase,
  serveCapabilities,
  serveIndex,
  serveRoot,
} from "./discovery.ts";
import type { Answer, Authorize, Exchange, Scope } from "./exchange.ts";
import { controlFormat } from "./formats.ts";
import { asksForPages } from "./page-position.ts";
import { continuePages, startPages } from "./pages.ts";
import { invalid } from "./query.ts";
import { serveList, serveResource, serveRevisions } from "./reads.ts";
import { refusal, serverFailure, wrongMethod } from "./responses.ts";
import { parseRoute, type Route } from "./route.ts";
import { serveExport, serveImport } from "./transfer.ts";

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
  };
  return async (request) =>
    finishReply(scope, request, await settle(scope, request));
}

async function settle(scope: Scope, request: Request): Promise<Response> {
  const cause = crypto.randomUUID();
  try {
    return await respond(scope, request, cause);
  } catch (error) {
    scope.reportFault({ error, cause });
    return serverFailure(error);
  }
}

const READS: ReadonlyArray<string> = ["GET", "HEAD"];
const WRITES: ReadonlyArray<string> = ["POST"];

const methodsAt = ({ kind }: Route): ReadonlyArray<string> =>
  kind === "import" || kind === "call" ? WRITES : READS;

// Preflights carry no credentials, so they are answered before authorization,
// and so is discovery. Everything else learns nothing until it is admitted.
async function respond(
  scope: Scope,
  request: Request,
  cause: string,
): Promise<Response> {
  if (request.method === "OPTIONS") return preflight();
  const url = new URL(request.url);
  const route = parseRoute({
    pathname: url.pathname,
    basePath: scope.base.pathname,
  });
  if (!(route.ok && route.value.kind === "root")) {
    const blocked = await scope.authorize?.(request);
    if (blocked !== undefined) return blocked;
  }
  if (!route.ok) return refusal(route.error);
  const methods = methodsAt(route.value);
  if (!methods.includes(request.method))
    return wrongMethod(["OPTIONS", ...methods]);
  const metadata = refuseMetadata(request);
  if (!metadata.ok) return refusal(metadata.error);
  const control = controlFormat({ request, url });
  if (!control.ok) return refusal(control.error);
  const answer = await dispatch(
    { scope, cause, ...control.value },
    route.value,
  );
  return answer.ok ? answer.value : refusal(answer.error);
}

const METADATA_FIELD = "bdp-meta-";

// The capabilities declare no service metadata, so every field that claims to
// carry some is unknown.
function refuseMetadata(request: Request): Result<undefined, Fault> {
  const field = [...request.headers.keys()].find((name) =>
    name.startsWith(METADATA_FIELD),
  );
  return field === undefined ?
      ok(undefined)
    : invalid(`Undeclared service metadata: ${field}`);
}

// HEAD runs as GET; `finishReply` drops the body.
function dispatch(exchange: Exchange, route: Route): Answer | Promise<Answer> {
  if (asksForPages(exchange, route)) return startPages(exchange, route);
  switch (route.kind) {
    case "page":
      return continuePages(exchange, route.token);
    case "root":
      return serveRoot(exchange);
    case "capabilities":
      return serveCapabilities(exchange);
    case "types":
    case "operations":
      return serveIndex(exchange, route.kind);
    case "list":
      return serveList(exchange);
    case "changes":
      return serveChanges(exchange);
    case "export":
      return serveExport(exchange);
    case "import":
      return serveImport(exchange);
    case "show":
      return serveResource(exchange, route.id);
    case "revisions":
      return serveRevisions(exchange, route.id);
    case "call":
      return serveCall(exchange, route.id);
    default:
      return assertNever(route);
  }
}

// What an authenticating scope answers may depend on the caller, so nothing of
// it may be shared.
async function finishReply(
  scope: Scope,
  request: Request,
  response: Response,
): Promise<Response> {
  const headers = withReplyHeaders(new Headers(response.headers));
  if (scope.authorize !== undefined)
    headers.set("cache-control", "private, no-store");
  const { status } = response;
  if (request.method !== "HEAD")
    return new Response(response.body, { status, headers });
  await response.body?.cancel();
  return new Response(null, { status, headers });
}
