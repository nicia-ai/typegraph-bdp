import type { ResourceId, Revision } from "../contracts.ts";
import { capabilitiesId, changesId } from "../domain/intrinsic-lifecycle.ts";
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

// The query controls only a channel read takes; a resource read named with any
// of them is a pull. `format` is not one: it selects a transport, read alike
// from its header and its query parameter.
const pullControls = ["after", "from", "limit", "filter", "where"] as const;

// A resource path reads as a channel when it asks for a stream or names a pull
// control. The changefeed is a channel unless a revision pins its descriptor,
// and the capabilities resource never is one.
function readsAsPull(
  input: Readonly<{ id: ResourceId; url: URL; transport: Transport }>,
): boolean {
  const { id, url, transport } = input;
  if (id === capabilitiesId) return false;
  return (
    transport !== "page" ||
    pullControls.some((name) => url.searchParams.has(name)) ||
    (id === changesId && !url.searchParams.has("revision"))
  );
}

function readResource(
  input: Readonly<{ id: ResourceId; request: Request; url: URL }>,
): Input<Read> {
  const { id, request, url } = input;
  const transport = readTransport(request, url);
  if (!transport.ok) return transport;
  if (readsAsPull({ id, url, transport: transport.value }))
    return ok({ kind: "pull", id, transport: transport.value });
  if (transport.value !== "page")
    return err(invalid("Only JSON is offered for this resource"));
  const revision = readPin(url);
  if (!revision.ok) return revision;
  return ok(
    revision.value === undefined ?
      { kind: "resource", id }
    : { kind: "pinned", id, revision: revision.value },
  );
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
      return route.action === "revisions" ?
          ok({ kind: "history", id: route.id })
        : err(
            unsupported(
              `${route.action} is unsupported with ${request.method}`,
            ),
          );
    case "resource":
      return readResource({ id: route.id, request, url });
    default:
      return assertNever(route);
  }
}
