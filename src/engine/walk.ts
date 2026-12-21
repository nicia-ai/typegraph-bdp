import { isLive, type LiveResource } from "../contracts.ts";
import type { GraphArguments } from "../contracts/calls.ts";
import { compareCodePoints } from "../domain/compare.ts";
import { type Edge, edgesFrom } from "../domain/traversal.ts";
import type { OperationContext } from "./implementation.ts";

// Walks the stored references of current resources outward from its roots,
// reading only what it reaches. An edge counts only between two live resources.

export type Reached = Readonly<{
  nodes: ReadonlyArray<Readonly<{ resource: LiveResource; depth: number }>>;
  edges: ReadonlyArray<Edge>;
}>;

// Breadth first, each node once at its fewest hops, with every followed edge
// that joins two reached nodes. It stops as soon as it has passed `maximum`
// nodes, which a caller refuses to deliver.
export async function walkGraph(
  {
    catalog,
    read,
    referrers,
  }: Pick<OperationContext, "catalog" | "read" | "referrers">,
  input: Readonly<{
    roots: ReadonlyArray<LiveResource>;
    direction: GraphArguments["direction"];
    depth: number;
    edgeTypes: ReadonlyArray<string> | undefined;
    maximum: number;
  }>,
): Promise<Reached> {
  const { roots, direction, depth, edgeTypes, maximum } = input;
  const known = new Map<string, LiveResource | undefined>(
    roots.map((resource) => [resource.id.id, resource]),
  );
  const live = async (id: string): Promise<LiveResource | undefined> => {
    if (!known.has(id)) {
      const found = await read(id);
      known.set(id, found !== undefined && isLive(found) ? found : undefined);
    }
    return known.get(id);
  };
  const followed = (resource: LiveResource): ReadonlyArray<Edge> =>
    edgesFrom(catalog, resource).filter(
      ({ type }) => edgeTypes === undefined || edgeTypes.includes(type),
    );
  const neighborsOf = async (
    resource: LiveResource,
  ): Promise<ReadonlyArray<string>> => {
    const { id } = resource.id;
    const found =
      direction === "in" ? [] : followed(resource).map(({ to }) => to);
    if (direction === "out") return found;
    for (const owner of new Set(await referrers(id))) {
      const candidate = await live(owner);
      if (
        candidate !== undefined &&
        followed(candidate).some(({ to }) => to === id)
      )
        found.push(owner);
    }
    return found;
  };

  const reached = new Map<string, Reached["nodes"][number]>(
    roots.map((resource) => [resource.id.id, { resource, depth: 0 }]),
  );
  let frontier = [...roots];
  for (let hops = 1; hops <= depth && frontier.length > 0; hops += 1) {
    const next: LiveResource[] = [];
    for (const from of frontier)
      for (const id of await neighborsOf(from)) {
        const resource = reached.has(id) ? undefined : await live(id);
        if (resource === undefined) continue;
        reached.set(id, { resource, depth: hops });
        next.push(resource);
        if (reached.size > maximum) return reachedFrom(reached, followed);
      }
    frontier = next;
  }
  return reachedFrom(reached, followed);
}

function reachedFrom(
  reached: ReadonlyMap<string, Reached["nodes"][number]>,
  followed: (resource: LiveResource) => ReadonlyArray<Edge>,
): Reached {
  const nodes = [...reached.values()].toSorted((left, right) =>
    left.depth === right.depth ?
      compareCodePoints(left.resource.id.id, right.resource.id.id)
    : left.depth - right.depth,
  );
  return {
    nodes,
    edges: nodes.flatMap(({ resource }) =>
      followed(resource).filter(({ to }) => reached.has(to)),
    ),
  };
}
