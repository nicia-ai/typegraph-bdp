import type { ResourceId, Revision } from "../contracts.ts";
import { assertNever, err, ok } from "../result.ts";
import { type Input, readPin, validateQuery } from "./input.ts";
import { invalid, unsupported } from "./responses.ts";
import type { Route } from "./route.ts";
import { acceptJson, readTransport, type Transport } from "./transport.ts";

// What a GET (or HEAD) asks of the scope.
export type Read =
  | Readonly<{ kind: "discovery" | "openapi" | "enumerate" }>
  | Readonly<{ kind: "history"; id: ResourceId }>
  | Readonly<{ kind: "pull"; id: ResourceId; transport: Transport }>
  | Readonly<{ kind: "resource"; id: ResourceId }>
  | Readonly<{ kind: "pinned"; id: ResourceId; revision: Revision }>
  | Readonly<{ kind: "channel"; token: string }>
  | Readonly<{ kind: "channel-pull"; token: string; transport: Transport }>;

// A bare resource path is always `show`: a channel's items are pulled through
// the action fence, so its bare path reads the channel's descriptor.
const showParameters = [
  "revision",
  "include",
  "omit",
  "expand",
  "select",
] as const;

function readShow(input: Readonly<{ id: ResourceId; url: URL }>): Input<Read> {
  const { id, url } = input;
  const query = validateQuery(url, showParameters);
  if (!query.ok) return query;
  const revision = readPin(url);
  if (!revision.ok) return revision;
  return ok(
    revision.value === undefined ?
      { kind: "resource", id }
    : { kind: "pinned", id, revision: revision.value },
  );
}

const refuse = (action: string, request: Request): Input<never> =>
  err(unsupported(`${action} is unsupported with ${request.method}`));

export function classifyRead(
  input: Readonly<{ route: Route; request: Request; url: URL }>,
): Input<Read> {
  const read = classify(input);
  if (!read.ok || !answersJson(read.value)) return read;
  const accepted = acceptJson(input.request);
  return accepted.ok ? read : accepted;
}

const answersJson = (read: Read): boolean => {
  switch (read.kind) {
    case "discovery":
    case "openapi":
      return false;
    case "pull":
    case "channel-pull":
      return read.transport === "page";
    case "enumerate":
    case "history":
    case "resource":
    case "pinned":
    case "channel":
      return true;
    default:
      return assertNever(read);
  }
};

function classify(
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
      return route.action === "enumerate" ?
          ok({ kind: "enumerate" })
        : refuse(route.action, request);
    case "resource-action": {
      if (route.action === "revisions")
        return ok({ kind: "history", id: route.id });
      if (route.action !== "pull") return refuse(route.action, request);
      const transport = readTransport(request, url);
      return transport.ok ?
          ok({ kind: "pull", id: route.id, transport: transport.value })
        : transport;
    }
    case "resource":
      return readShow({ id: route.id, url });
    case "channel": {
      if (route.action === undefined) {
        const query = validateQuery(url, showParameters);
        if (!query.ok) return query;
        return url.searchParams.has("revision") ?
            err(invalid("A channel keeps no revisions to pin"))
          : ok({ kind: "channel", token: route.token });
      }
      if (route.action !== "pull") return refuse(route.action, request);
      const transport = readTransport(request, url);
      return transport.ok ?
          ok({
            kind: "channel-pull",
            token: route.token,
            transport: transport.value,
          })
        : transport;
    }
    default:
      return assertNever(route);
  }
}
