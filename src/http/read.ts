import type { ResourceId, Revision } from "../contracts.ts";
import { assertNever, err, ok } from "../result.ts";
import { type Input, readPin, validateQuery } from "./input.ts";
import { invalid, unsupported } from "./responses.ts";
import type { Route } from "./route.ts";
import { readTransport, type Transport } from "./transport.ts";

// What a GET (or HEAD) asks of the scope.
export type Read =
  | Readonly<{ kind: "discovery" | "openapi" | "list" }>
  | Readonly<{ kind: "history"; id: ResourceId }>
  | Readonly<{ kind: "pull"; id: ResourceId; transport: Transport }>
  | Readonly<{ kind: "resource"; id: ResourceId }>
  | Readonly<{ kind: "pinned"; id: ResourceId; revision: Revision }>;

// A bare resource path is always `get`: a channel's events are pulled through
// the action fence, so its bare path reads the channel's descriptor. `format`
// is read alike from its header and its query parameter.
const getParameters = [
  "revision",
  "include",
  "omit",
  "expand",
  "select",
  "format",
] as const;

function readResource(
  input: Readonly<{ id: ResourceId; request: Request; url: URL }>,
): Input<Read> {
  const { id, request, url } = input;
  const query = validateQuery(url, getParameters);
  if (!query.ok) return query;
  const transport = readTransport(request, url);
  if (!transport.ok) return transport;
  if (transport.value !== "page")
    return err(invalid("Only JSON is offered for a resource read"));
  const revision = readPin(url);
  if (!revision.ok) return revision;
  return ok(
    revision.value === undefined ?
      { kind: "resource", id }
    : { kind: "pinned", id, revision: revision.value },
  );
}

function readPull(
  input: Readonly<{ id: ResourceId; request: Request; url: URL }>,
): Input<Read> {
  const { id, request, url } = input;
  const transport = readTransport(request, url);
  return transport.ok ?
      ok({ kind: "pull", id, transport: transport.value })
    : transport;
}

export function classifyRead(
  input: Readonly<{ route: Route; request: Request; url: URL }>,
): Input<Read> {
  const { route, request, url } = input;
  switch (route.kind) {
    case "root":
    case "openapi": {
      const query = validateQuery(url, []);
      if (!query.ok) return query;
      return ok({ kind: route.kind === "root" ? "discovery" : "openapi" });
    }
    case "scope-action":
      return route.action === "list" ?
          ok({ kind: "list" })
        : err(
            unsupported(
              `${route.action} is unsupported with ${request.method}`,
            ),
          );
    case "resource-action":
      if (route.action === "revisions")
        return ok({ kind: "history", id: route.id });
      if (route.action === "pull")
        return readPull({ id: route.id, request, url });
      return err(
        unsupported(`${route.action} is unsupported with ${request.method}`),
      );
    case "resource":
      return readResource({ id: route.id, request, url });
    default:
      return assertNever(route);
  }
}
