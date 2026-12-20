import type { LiveResource, ResourceRef } from "../contracts.ts";
import type { GraphArguments } from "../contracts/calls.ts";
import type { EdgeDirection } from "../contracts/conditions.ts";
import { compareCodePoints } from "./compare.ts";
import type { Catalog } from "./packages/catalog.ts";
import type { Neighbors } from "./predicate.ts";
import { localTarget, occurrencesOf } from "./references.ts";

// The stored references of one snapshot of current resources, walked in either
// direction. An edge counts only between two resources the snapshot holds.

export type Edge = Readonly<{
  pointer: string;
  type: string;
  source: ResourceRef;
  target: ResourceRef;
  from: string;
  to: string;
}>;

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
  for (const resource of resources)
    for (const { pointer, path, target } of occurrencesOf(catalog, resource)) {
      const to = localTarget(target);
      if (to === undefined || !byId.has(to)) continue;
      const from = resource.id.id;
      const edge = {
        pointer,
        type: path,
        source: resource.id,
        target,
        from,
        to,
      };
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

export type Reached = Readonly<{
  nodes: ReadonlyArray<Readonly<{ resource: LiveResource; depth: number }>>;
  edges: ReadonlyArray<Edge>;
}>;

// Breadth first from the roots, each node once at its fewest hops, with every
// followed edge that joins two reached nodes.
export function traverse(
  input: Readonly<{
    graph: ReferenceGraph;
    roots: ReadonlyArray<LiveResource>;
    direction: GraphArguments["direction"];
    depth: number;
    edgeTypes: ReadonlyArray<string> | undefined;
  }>,
): Reached {
  const { graph, roots, direction, depth, edgeTypes } = input;
  const follows = ({ type }: Edge): boolean =>
    edgeTypes === undefined || edgeTypes.includes(type);
  const reached = new Map<string, Reached["nodes"][number]>(
    roots.map((resource) => [resource.id.id, { resource, depth: 0 }]),
  );
  let frontier = [...reached.keys()];
  for (let hops = 1; hops <= depth && frontier.length > 0; hops++) {
    const next: string[] = [];
    for (const id of frontier)
      for (const walked of ["out", "in"] as const) {
        if (direction !== "both" && direction !== walked) continue;
        for (const edge of graph.edges({ id, direction: walked })) {
          const other = walked === "out" ? edge.to : edge.from;
          const resource = graph.resource(other);
          if (!follows(edge) || reached.has(other) || resource === undefined)
            continue;
          reached.set(other, { resource, depth: hops });
          next.push(other);
        }
      }
    frontier = next;
  }
  const nodes = [...reached.values()].toSorted((left, right) =>
    left.depth === right.depth ?
      compareCodePoints(left.resource.id.id, right.resource.id.id)
    : left.depth - right.depth,
  );
  return {
    nodes,
    edges: nodes.flatMap(({ resource }) =>
      graph
        .edges({ id: resource.id.id, direction: "out" })
        .filter((edge) => follows(edge) && reached.has(edge.to)),
    ),
  };
}
