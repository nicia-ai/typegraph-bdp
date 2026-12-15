import type { ResourceId, Revision } from "../contracts.ts";
import { assertNever, err, ok } from "../result.ts";
import { type Input, readPin, validateQuery } from "./input.ts";
import { JSON_MEDIA_TYPE, negotiate } from "./negotiation.ts";
import { unsupported } from "./responses.ts";
import type { Route } from "./route.ts";

// What a GET (or HEAD) asks of the scope.
export type Read =
  | Readonly<{ kind: "discovery" | "openapi" | "enumerate" | "changes" }>
  | Readonly<{ kind: "history"; id: ResourceId }>
  | Readonly<{ kind: "resource"; id: ResourceId }>
  | Readonly<{ kind: "pinned"; id: ResourceId; revision: Revision }>;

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

// Every read but discovery, the static OpenAPI document and the change log
// answers JSON, so an Accept that excludes JSON is refused rather than ignored.
// The change log negotiates its own media types.
export function classifyRead(
  input: Readonly<{ route: Route; request: Request; url: URL }>,
): Input<Read> {
  const read = classify(input);
  if (!read.ok || !answersJson(read.value)) return read;
  const accepted = negotiate(input.request, [JSON_MEDIA_TYPE]);
  return accepted.ok ? read : accepted;
}

const answersJson = (read: Read): boolean => {
  switch (read.kind) {
    case "discovery":
    case "openapi":
    case "changes":
      return false;
    case "enumerate":
    case "history":
    case "resource":
    case "pinned":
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
      return route.action === "enumerate" || route.action === "changes" ?
          ok({ kind: route.action })
        : refuse(route.action, request);
    case "resource-action":
      return route.action === "revisions" ?
          ok({ kind: "history", id: route.id })
        : refuse(route.action, request);
    case "resource":
      return readShow({ id: route.id, url });
    default:
      return assertNever(route);
  }
}
