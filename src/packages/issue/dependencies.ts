import { z } from "zod";

import type { JsonValue, LiveResource, Metadata } from "../../contracts.ts";
import {
  type ComputedView,
  isInstance,
  ownersOf,
} from "../../domain/computed.ts";
import { hasClosed } from "../../domain/issue-lifecycle.ts";
import {
  decodePointer,
  isJsonObject,
  memberOf,
  toJson,
  valueAt,
} from "../../domain/json.ts";
import type { Catalog } from "../../domain/packages/catalog.ts";
import { RELATIONSHIP_TAG } from "../../domain/packages/extension.ts";
import { typeKey } from "../../domain/packages/relationships.ts";
import { type Occurrence, occurrencesOf } from "../../domain/references.ts";
import { requireDefined } from "../../result.ts";
import { DEPENDENCY, ISSUE } from "./types.ts";

// What an issue depends on, and which of those dependencies block it.

const PARENT = "parent";
const HARD_BLOCKS: ReadonlySet<string> = new Set([
  "Blocks",
  "ConditionalBlocks",
]);
const WAIT = "WaitsFor";

export const isClosed = ({ body }: LiveResource): boolean => hasClosed(body);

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

export const openChildrenOf = (
  view: ComputedView,
  id: string,
): ReadonlyArray<LiveResource> =>
  childrenOf(view, id).filter((child) => !isClosed(child));

export function parentOf(
  view: ComputedView,
  { body }: LiveResource,
): LiveResource | undefined {
  const id = memberOf(memberOf(body, PARENT), "id");
  return typeof id === "string" ? view.resource(id) : undefined;
}

const GATES: ReadonlySet<JsonValue> = new Set(["all-children", "any-children"]);
const gateOf = (metadata: JsonValue | undefined): JsonValue =>
  memberOf(metadata, "gate") ?? "all-children";

// Whether a dependency waits on a gate this service can evaluate.
export const hasKnownGate = ({ type, value }: Entry): boolean =>
  type !== WAIT || GATES.has(gateOf(memberOf(value, "metadata")));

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
  const gate = gateOf(metadata);
  if (gate === "all-children") return !children.every(isClosed);
  if (gate === "any-children")
    return children.length > 0 && !children.some(isClosed);
  return true;
}

function blocks(
  view: ComputedView,
  { type, value }: Entry,
  target: LiveResource,
): boolean {
  if (HARD_BLOCKS.has(type)) return !isClosed(target);
  return type === WAIT && awaits(view, target, memberOf(value, "metadata"));
}

// One dependency as the operations deliver it. The compact parent is an entry
// like any other, though it is stored without a tag.
export type Entry = Readonly<{
  spelling: string;
  // The type's name, without its package.
  type: string;
  // The target's identity.
  target: string;
  // The stored value, or the one a parent stands for.
  value: Metadata;
}>;
export const PARENT_CHILD = "parent-child";

const entryOf = (
  issue: LiveResource,
  { pointer, target, relationship }: Occurrence,
): Entry => {
  const path = decodePointer(pointer);
  const stored =
    path.length === 1 ? undefined : valueAt(issue.body, path.slice(0, -1));
  const value: Metadata =
    isJsonObject(stored) ? stored : (
      { kind: PARENT_CHILD, target: toJson(target) ?? null }
    );
  return {
    spelling: z.string().parse(memberOf(value, RELATIONSHIP_TAG)),
    type: requireDefined(relationship, pointer).type.type,
    target: target.id,
    value,
  };
};

export const entriesOf = (
  catalog: Catalog,
  issue: LiveResource,
): ReadonlyArray<Entry> =>
  effectiveDependencies(catalog, issue).map((dependency) =>
    entryOf(issue, dependency),
  );

// The entries that directly block an issue, each with the issue it waits on. A
// pinned dependency on an issue retired since blocks nothing.
export function blockingEntries(
  view: ComputedView,
  issue: LiveResource,
): ReadonlyArray<Readonly<{ entry: Entry; blocker: LiveResource }>> {
  return entriesOf(view.catalog, issue).flatMap((entry) => {
    const blocker = view.resource(entry.target);
    return (
        blocker !== undefined &&
          isInstance(view, blocker, ISSUE) &&
          blocks(view, entry, blocker)
      ) ?
        [{ entry, blocker }]
      : [];
  });
}

export const blockersOf = (
  view: ComputedView,
  issue: LiveResource,
): ReadonlyArray<LiveResource> =>
  blockingEntries(view, issue).map(({ blocker }) => blocker);

const SCHEDULING: ReadonlySet<string> = new Set([
  ...HARD_BLOCKS,
  "ParentChild",
]);
export const isScheduling = ({ type }: Pick<Entry, "type">): boolean =>
  SCHEDULING.has(type);

// The issues an issue's own entries name.
export const dependenciesIn =
  (view: ComputedView, matches: (entry: Entry) => boolean = () => true) =>
  (issue: LiveResource): ReadonlyArray<LiveResource> =>
    entriesOf(view.catalog, issue)
      .filter(matches)
      .flatMap(({ target }) => {
        const found = view.resource(target);
        return found === undefined ? [] : [found];
      });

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
