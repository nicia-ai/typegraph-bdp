import type { ResourceId } from "../contracts.ts";
import { LIMITS, resourceIdSchema } from "../contracts.ts";
import { err, ok } from "../result.ts";
import { CHANNEL_ROOT } from "./channels.ts";
import type { Input } from "./input.ts";
import { invalid, missing } from "./responses.ts";

const scopeActions = ["enumerate", "create", "export", "import"] as const;
const resourceActions = [
  "revisions",
  "pull",
  "push",
  "call",
  "show",
  "put",
  "patch",
  "delete",
] as const;

type ScopeAction = (typeof scopeActions)[number];
type ResourceAction = (typeof resourceActions)[number];

export type Route =
  | Readonly<{ kind: "root" | "openapi" }>
  | Readonly<{ kind: "scope-action"; action: ScopeAction }>
  | Readonly<{
      kind: "resource-action";
      action: ResourceAction;
      id: ResourceId;
    }>
  | Readonly<{ kind: "resource"; id: ResourceId }>
  // A channel an enumeration or a history opened, named by its token.
  | Readonly<{ kind: "channel"; token: string; action?: ResourceAction }>;

export function localUrl(base: URL, id: string): string {
  const path = id
    .split("/")
    .map((segment) => (segment === "-" ? "%2D" : encodeURIComponent(segment)))
    .join("/");
  return new URL(path, base).href;
}

// A channel id is a token under the channel root, minted by this scope.
function channelToken(path: string): string | undefined {
  const prefix = `${CHANNEL_ROOT}/`;
  return path.startsWith(prefix) && path.length <= LIMITS.channelIdLength ?
      path.slice(prefix.length)
    : undefined;
}

function decodeResourcePath(path: string): Input<ResourceId> {
  const segments = path.split("/");
  if (segments.includes("-")) return err(missing());
  try {
    const decoded = segments.map((segment) => decodeURIComponent(segment));
    if (decoded.some((segment) => segment.includes("/"))) {
      return err(invalid("Encode path separators as literal slashes"));
    }
    const parsed = resourceIdSchema.safeParse(decoded.join("/"));
    if (parsed.success) return ok(parsed.data);
    // No resource can hold such an id, but a client must learn it is the
    // length it sent that is refused, not that nothing is there yet.
    return parsed.error.issues.some((issue) => issue.code === "too_big") ?
        err(
          invalid(
            `A resource id is at most ${String(LIMITS.idLength)} UTF-16 code units`,
          ),
        )
      : err(missing());
  } catch (error) {
    if (!(error instanceof URIError)) throw error;
    return err(invalid("The resource path contains invalid URI encoding"));
  }
}

export function parseRoute(input: {
  pathname: string;
  basePath: string;
}): Input<Route> {
  const { pathname, basePath } = input;
  if (pathname === basePath.slice(0, -1)) return ok({ kind: "root" });
  if (!pathname.startsWith(basePath)) return err(missing());
  const path = pathname.slice(basePath.length - 1);
  if (path === "/") return ok({ kind: "root" });
  if (path === "/bdp/openapi") return ok({ kind: "openapi" });
  const fence = path.lastIndexOf("/-/");
  if (fence < 0) {
    const channel = channelToken(path.slice(1));
    if (channel !== undefined) return ok({ kind: "channel", token: channel });
    const id = decodeResourcePath(path.slice(1));
    return id.ok ? ok({ kind: "resource", id: id.value }) : id;
  }
  const action = path.slice(fence + 3);
  if (fence === 0) {
    const matched = scopeActions.find((candidate) => candidate === action);
    return matched === undefined ?
        err(missing())
      : ok({ kind: "scope-action", action: matched });
  }
  const matched = resourceActions.find((candidate) => candidate === action);
  if (matched === undefined) return err(missing());
  const channel = channelToken(path.slice(1, fence));
  if (channel !== undefined)
    return ok({ kind: "channel", token: channel, action: matched });
  const id = decodeResourcePath(path.slice(1, fence));
  return id.ok ?
      ok({ kind: "resource-action", action: matched, id: id.value })
    : id;
}
