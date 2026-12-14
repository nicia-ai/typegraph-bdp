import { HTTP_STATUS } from "../contracts.ts";
import { assertNever } from "../result.ts";
import { offersPull } from "./channels.ts";
import type { ScopeModel } from "./handler.ts";
import type { Route } from "./route.ts";

type Service = ScopeModel["service"];

const reads = ["GET", "HEAD"] as const;

// The methods the scope answers at a route, from the primitives it offers.
function allowedAt(route: Route, service: Service): ReadonlyArray<string> {
  switch (route.kind) {
    case "root":
    case "openapi":
      return reads;
    case "scope-action":
      return (
        route.action === "enumerate" && service.enumerate !== undefined ? reads
        : route.action === "create" && service.create !== undefined ? ["POST"]
        : []
      );
    case "resource-action":
      return (
          (route.action === "revisions" && service.revisions !== undefined) ||
            (route.action === "pull" && offersPull(service))
        ) ?
          reads
        : [];
    case "channel":
      return route.action === undefined || route.action === "pull" ? reads : [];
    case "resource":
      return [
        ...reads,
        ...(service.put === undefined ? [] : ["PUT"]),
        ...(service.patch === undefined ? [] : ["PATCH"]),
        ...(service.delete === undefined ? [] : ["DELETE"]),
      ];
    default:
      return assertNever(route);
  }
}

// RFC 9110 §15.5.6: a 405 names the methods the target does allow. Every path
// also answers a CORS preflight.
export function withAllow(
  response: Response,
  input: Readonly<{ route: Route; service: Service }>,
): Response {
  if (response.status !== HTTP_STATUS.METHOD_NOT_ALLOWED) return response;
  const { route, service } = input;
  const headers = new Headers(response.headers);
  headers.set("Allow", ["OPTIONS", ...allowedAt(route, service)].join(", "));
  return new Response(response.body, { status: response.status, headers });
}
