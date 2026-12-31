import type { JsonValue, LiveResource } from "../contracts.ts";
import type { SortKey } from "../contracts/conditions.ts";
import { compareCodePoints } from "./compare.ts";
import { toJson, valueAt } from "./json.ts";
import { compareSameType } from "./predicate.ts";

// Orders resources by declared keys. Ties, and a read with no keys, fall back
// to the full ID in UTF-8 byte order, which is code point order.

const RANK = {
  structured: 0,
  null: 1,
  boolean: 2,
  number: 3,
  string: 4,
} as const;

function rankOf(value: JsonValue | undefined): number {
  if (value === null) return RANK.null;
  if (typeof value === "boolean") return RANK.boolean;
  if (typeof value === "number") return RANK.number;
  return typeof value === "string" ? RANK.string : RANK.structured;
}

function compareValues(
  left: JsonValue | undefined,
  right: JsonValue | undefined,
): number {
  const byRank = rankOf(left) - rankOf(right);
  if (byRank !== 0) return byRank;
  return (
      left === undefined ||
        right === undefined ||
        (typeof left === "object" && left !== null) ||
        (typeof right === "object" && right !== null)
    ) ?
      0
    : compareSameType(left, right);
}

export const byId = (left: LiveResource, right: LiveResource): number =>
  compareCodePoints(left.id.id, right.id.id);

// The part of a List in ID order that a caller asked for: the first `limit`
// resources after an ID that pass a test. Each bound is optional.
export type ListWindow = Readonly<{
  after?: string | undefined;
  matching?: ((resource: LiveResource) => boolean) | undefined;
  limit?: number | undefined;
}>;

export const isPast = (id: string, after: string | undefined): boolean =>
  after === undefined || compareCodePoints(id, after) > 0;

export const inWindow = (
  resources: ReadonlyArray<LiveResource>,
  { after, matching = () => true, limit }: ListWindow,
): ReadonlyArray<LiveResource> =>
  resources
    .filter((resource) => isPast(resource.id.id, after) && matching(resource))
    .toSorted(byId)
    .slice(0, limit);

export function sortResources(
  resources: ReadonlyArray<LiveResource>,
  keys: ReadonlyArray<SortKey>,
): ReadonlyArray<LiveResource> {
  if (keys.length === 0) return resources.toSorted(byId);
  return resources
    .map((resource) => {
      const document = toJson(resource);
      return {
        resource,
        values: keys.map(({ field }) => valueAt(document, field)),
      };
    })
    .toSorted((left, right) => {
      for (const [index, { direction }] of keys.entries()) {
        const order = compareValues(left.values[index], right.values[index]);
        if (order !== 0) return direction === "desc" ? -order : order;
      }
      return byId(left.resource, right.resource);
    })
    .map(({ resource }) => resource);
}
