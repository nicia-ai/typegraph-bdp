import type { Fault, ResourceId } from "../contracts.ts";
import { LIMITS, resourceIdSchema } from "../contracts.ts";
import { err, ok, type Result } from "../result.ts";
import { invalid } from "./query.ts";

// The intrinsics behind the action fence: those of the scope, whose left side
// is empty, and those of one resource.
const SCOPE_ACTIONS = [
  "capabilities",
  "list",
  "changes",
  "types",
  "operations",
  "export",
  "import",
] as const;
const RESOURCE_ACTIONS = ["revisions", "call"] as const;
export type ScopeAction = (typeof SCOPE_ACTIONS)[number];
type ResourceAction = (typeof RESOURCE_ACTIONS)[number];

export type Route =
  | Readonly<{ kind: "root" }>
  | Readonly<{ kind: "page"; token: string }>
  | Readonly<{ kind: ScopeAction }>
  | Readonly<{ kind: ResourceAction; id: ResourceId }>
  | Readonly<{ kind: "show"; id: ResourceId }>;

export const scopeActionUrl = (base: URL, action: ScopeAction): string =>
  new URL(`-/${action}`, base).href;

const PAGES = "pages/";
export const pageUrl = (base: URL, token: string): URL =>
  new URL(`-/${PAGES}${token}`, base);

const missing = err<Fault>({ code: "resource-not-found" });

function decodeResourcePath(path: string): Result<ResourceId, Fault> {
  const segments = path.split("/");
  if (segments.includes("-")) return missing;
  try {
    const decoded = segments.map((segment) => decodeURIComponent(segment));
    if (decoded.some((segment) => segment.includes("/")))
      return invalid("Encode path separators as literal slashes");
    const parsed = resourceIdSchema.safeParse(decoded.join("/"));
    if (parsed.success) return ok(parsed.data);
    // No resource can hold such an ID, but a client must learn it is the
    // length it sent that is refused, not that nothing is there yet.
    return parsed.error.issues.some((issue) => issue.code === "too_big") ?
        invalid(
          `A resource ID is at most ${String(LIMITS.idLength)} UTF-16 code units`,
        )
      : missing;
  } catch (error) {
    if (!(error instanceof URIError)) throw error;
    return invalid("The resource path contains invalid percent-encoding");
  }
}

// Matches the fence on the raw path, so an encoded hyphen stays part of an ID.
export function parseRoute(
  input: Readonly<{ pathname: string; basePath: string }>,
): Result<Route, Fault> {
  const { pathname, basePath } = input;
  if (pathname === basePath || `${pathname}/` === basePath)
    return ok({ kind: "root" });
  if (!pathname.startsWith(basePath)) return missing;
  const path = pathname.slice(basePath.length - 1);
  const fence = path.lastIndexOf("/-/");
  if (fence < 0) {
    const id = decodeResourcePath(path.slice(1));
    return id.ok ? ok({ kind: "show", id: id.value }) : id;
  }
  const name = path.slice(fence + 3);
  if (fence === 0) {
    const token = name.startsWith(PAGES) ? name.slice(PAGES.length) : "";
    if (token !== "" && !token.includes("/"))
      return ok({ kind: "page", token });
    const action = SCOPE_ACTIONS.find((candidate) => candidate === name);
    return action === undefined ? missing : ok({ kind: action });
  }
  const action = RESOURCE_ACTIONS.find((candidate) => candidate === name);
  if (action === undefined) return missing;
  const id = decodeResourcePath(path.slice(1, fence));
  return id.ok ? ok({ kind: action, id: id.value }) : id;
}
