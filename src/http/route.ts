import type { Fault, ResourceId } from "../contracts.ts";
import { LIMITS, resourceIdSchema } from "../contracts.ts";
import { invalid } from "../domain/fault.ts";
import { err, ok, type Result } from "../result.ts";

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
const CONTINUATIONS = ["pages", "imports"] as const;
export type ScopeAction = (typeof SCOPE_ACTIONS)[number];
type ResourceAction = (typeof RESOURCE_ACTIONS)[number];
type Continuation = (typeof CONTINUATIONS)[number];

export type Route =
  | Readonly<{ kind: "root" }>
  | Readonly<{ kind: Continuation; token: string }>
  | { [Kind in ScopeAction]: Readonly<{ kind: Kind }> }[ScopeAction]
  | {
      [Kind in ResourceAction]: Readonly<{ kind: Kind; id: ResourceId }>;
    }[ResourceAction]
  | Readonly<{ kind: "show"; id: ResourceId }>;

const FENCE = "-";
export const scopeActionUrl = (base: URL, action: ScopeAction): string =>
  new URL(`${FENCE}/${action}`, base).href;
export const continuationUrl = (
  base: URL,
  kind: Continuation,
  token: string,
): URL => new URL(`${FENCE}/${kind}/${token}`, base);

const missing = err<Fault>({ code: "resource-not-found" });

function readTarget(
  segments: ReadonlyArray<string>,
): Result<ResourceId, Fault> {
  try {
    const decoded = segments.map((segment) => decodeURIComponent(segment));
    if (decoded.some((segment) => /[/@]/u.test(segment)))
      return invalid("A target segment holds neither a slash nor an at sign");
    if (decoded.some((segment) => ["", ".", "..", FENCE].includes(segment)))
      return invalid("A target has an empty, dot or hyphen segment");
    const id = resourceIdSchema.safeParse(decoded.join("/"));
    return id.success ?
        ok(id.data)
      : invalid(
          `A resource ID is at most ${String(LIMITS.idLength)} UTF-16 code units of well-formed text`,
        );
  } catch (error) {
    if (!(error instanceof URIError)) throw error;
    return invalid("The resource path contains invalid percent-encoding");
  }
}

// Matches the fence on the raw path, so nothing decoded can become one.
export function parseRoute(
  input: Readonly<{ pathname: string; basePath: string }>,
): Result<Route, Fault> {
  const { pathname, basePath } = input;
  if (pathname === basePath || `${pathname}/` === basePath)
    return ok({ kind: "root" });
  if (!pathname.startsWith(basePath)) return missing;
  const segments = pathname.slice(basePath.length).split("/");
  const fence = segments.indexOf(FENCE);
  if (fence < 0) {
    const id = readTarget(segments);
    return id.ok ? ok({ kind: "show", id: id.value }) : id;
  }
  const [name, token, ...rest] = segments.slice(fence + 1);
  if (fence > 0) {
    const id = readTarget(segments.slice(0, fence));
    if (!id.ok) return id;
    const action = RESOURCE_ACTIONS.find((candidate) => candidate === name);
    return action === undefined || token !== undefined ?
        missing
      : ok({ kind: action, id: id.value });
  }
  if (token !== undefined) {
    const kind = CONTINUATIONS.find((candidate) => candidate === name);
    return kind === undefined || token === "" || rest.length > 0 ?
        missing
      : ok({ kind, token });
  }
  const action = SCOPE_ACTIONS.find((candidate) => candidate === name);
  return action === undefined ? missing : ok({ kind: action });
}
