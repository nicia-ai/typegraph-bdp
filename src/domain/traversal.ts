import type { LiveResource, ResourceRef } from "../contracts.ts";
import type { EdgeDirection } from "../contracts/conditions.ts";
import type { Catalog } from "./packages/catalog.ts";
import type { Neighbors } from "./predicate.ts";
import { localTarget, occurrencesOf } from "./references.ts";

// The stored references of one snapshot of current resources, in either
// direction. An edge counts only between two resources the snapshot holds.

export type Edge = Readonly<{
  pointer: string;
  type: string;
  source: ResourceRef;
  target: ResourceRef;
  from: string;
  to: string;
}>;

// The references one resource stores to resources of its scope, live or not.
export const edgesFrom = (
  catalog: Catalog,
  resource: LiveResource,
): ReadonlyArray<Edge> =>
  occurrencesOf(catalog, resource).flatMap(({ pointer, path, target }) => {
    const to = localTarget(target);
    return to === undefined ?
        []
      : [
          {
            pointer,
            type: path,
            source: resource.id,
            target,
            from: resource.id.id,
            to,
          },
        ];
  });

export type ReferenceGraph = Readonly<{
  resource: (id: string) => LiveResource | undefined;
  edges: (
    input: Readonly<{ id: string; direction: EdgeDirection }>,
  ) => ReadonlyArray<Edge>;
}>;

export function referenceGraph(
  catalog: Catalog,
  resources: ReadonlyArray<LiveResource>,
): ReferenceGraph {
  const byId = new Map(
    resources.map((resource) => [resource.id.id, resource] as const),
  );
  const outgoing = new Map<string, Edge[]>();
  const incoming = new Map<string, Edge[]>();
  for (const edge of resources.flatMap((item) => edgesFrom(catalog, item))) {
    const { from, to } = edge;
    if (!byId.has(to)) continue;
    outgoing.set(from, [...(outgoing.get(from) ?? []), edge]);
    incoming.set(to, [...(incoming.get(to) ?? []), edge]);
  }
  return {
    resource: (id) => byId.get(id),
    edges: ({ id, direction }) =>
      (direction === "out" ? outgoing : incoming).get(id) ?? [],
  };
}

export const neighborsIn =
  (graph: ReferenceGraph): Neighbors =>
  ({ id, edge, direction }) =>
    graph
      .edges({ id, direction })
      .filter(({ type }) => type === edge)
      .flatMap(({ from, to }) => {
        const neighbor = graph.resource(direction === "out" ? to : from);
        return neighbor === undefined ? [] : [neighbor];
      });
