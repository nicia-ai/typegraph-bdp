import type { LiveResource } from "../../contracts.ts";
import {
  type ComputedView,
  isInstance,
  ownersOf,
} from "../../domain/computed.ts";
import { decodePointer, memberOf, valueAt } from "../../domain/json.ts";
import type { Catalog } from "../../domain/packages/catalog.ts";
import { typeKey } from "../../domain/packages/relationships.ts";
import {
  localTarget,
  type Occurrence,
  occurrencesOf,
} from "../../domain/references.ts";
import { DEPENDENCY, ISSUE } from "./types.ts";

// What an issue depends on, and which of those dependencies block it.

const PARENT = "parent";
const HARD_BLOCKS: ReadonlySet<string> = new Set([
  "Blocks",
  "ConditionalBlocks",
]);
const WAIT = "WaitsFor";

export const isClosed = ({ body }: LiveResource): boolean =>
  typeof memberOf(body, "closedAt") === "string";

export const childrenOf = (
  view: ComputedView,
  id: string,
): ReadonlyArray<LiveResource> =>
  ownersOf({ view, id, type: ISSUE, property: PARENT });

export const isDependency = ({ relationship }: Occurrence): boolean =>
  relationship?.families.some(
    (family) => typeKey(family) === typeKey(DEPENDENCY),
  ) === true;

// The stored dependencies of an issue, its parent among them.
const effectiveDependencies = (
  catalog: Catalog,
  issue: LiveResource,
): ReadonlyArray<Occurrence> =>
  occurrencesOf(catalog, issue).filter(isDependency);

export function parentOf(
  view: ComputedView,
  { body }: LiveResource,
): LiveResource | undefined {
  const id = memberOf(memberOf(body, PARENT), "id");
  return typeof id === "string" ? view.resource(id) : undefined;
}

// Whether a wait is still unmet. A group without children passes either gate,
// and a gate this service does not know is never taken as met.
function awaits(
  view: ComputedView,
  target: LiveResource,
  metadata: ReturnType<typeof valueAt>,
): boolean {
  if (memberOf(metadata, "also_blocks") === true && !isClosed(target))
    return true;
  const children = childrenOf(view, target.id.id);
  const gate = memberOf(metadata, "gate") ?? "all-children";
  if (gate === "all-children") return !children.every(isClosed);
  if (gate === "any-children")
    return children.length > 0 && !children.some(isClosed);
  return true;
}

function blocks(
  input: Readonly<{
    view: ComputedView;
    issue: LiveResource;
    dependency: Occurrence;
    target: LiveResource;
  }>,
): boolean {
  const { view, issue, dependency, target } = input;
  const type = dependency.relationship?.type.type ?? "";
  if (HARD_BLOCKS.has(type)) return !isClosed(target);
  if (type !== WAIT) return false;
  const value = decodePointer(dependency.pointer).slice(0, -1);
  return awaits(view, target, valueAt(issue.body, [...value, "metadata"]));
}

// The distinct issues directly blocking this one. A pinned dependency on an
// issue retired since blocks nothing.
export function blockersOf(
  view: ComputedView,
  issue: LiveResource,
): ReadonlyArray<LiveResource> {
  return effectiveDependencies(view.catalog, issue).flatMap((dependency) => {
    const id = localTarget(dependency.target);
    const target = id === undefined ? undefined : view.resource(id);
    return (
        target !== undefined &&
          isInstance(view, target, ISSUE) &&
          blocks({ view, issue, dependency, target })
      ) ?
        [target]
      : [];
  });
}

// An open issue is blocked by a direct blocker or through a blocked parent.
export function isBlocked(view: ComputedView, issue: LiveResource): boolean {
  const seen = new Set<string>();
  for (
    let next: LiveResource | undefined = issue;
    next !== undefined && !isClosed(next) && !seen.has(next.id.id);
    next = parentOf(view, next)
  ) {
    if (blockersOf(view, next).length > 0) return true;
    seen.add(next.id.id);
  }
  return false;
}
