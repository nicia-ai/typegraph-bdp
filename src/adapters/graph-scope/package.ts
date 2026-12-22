import type { GraphDef, NodeType } from "@nicia-ai/typegraph";

import { localNameSchema, SET1_VERSION } from "../../contracts.ts";
import { MODEL } from "../../domain/packages/authorities.ts";
import {
  type Declaration,
  type Distribution,
  distributionSchema,
} from "../../domain/packages/distribution.ts";
import type { RetiresWith } from "../../domain/packages/extension.ts";
import { isReservedId } from "../../domain/resource-id.ts";
import { ValidationError } from "../../errors.ts";
import { replayNodes } from "../../graph.ts";
import { parseWith } from "../../parsing.ts";
import { declareKind } from "./json-schema.ts";

// A TypeGraph graph as one BDP package: a bead type per exposed node kind, and
// one per edge kind that holds its endpoints as managed links.

export type PackageIdentity = Readonly<{
  // The root prefix its types are installed under.
  name: string;
  // The absolute URI that names this one definition, for a graph that shares
  // it. Left out, it is derived from the definition, so a graph that changes
  // its kinds never publishes them under the old name.
  authority?: string;
  version: string;
}>;

type Pair = Readonly<{ from: string; to: string }>;
type ExposedNode = Readonly<{
  kind: string;
  type: NodeType;
  // The exposed kind this one is declared a subclass of, if it is only one.
  parent: string | undefined;
  // Whether deleting a node leaves its edges to block it.
  restricts: boolean;
}>;
type ExposedEdge = Readonly<{
  kind: string;
  schema: NodeType["schema"];
  description: string | undefined;
  // Every pair of exposed kinds an edge can join, subclasses included.
  pairs: ReadonlyArray<Pair>;
}>;
export type Exposure = Readonly<{
  nodes: ReadonlyArray<ExposedNode>;
  edges: ReadonlyArray<ExposedEdge>;
}>;

type EdgeTargets = GraphDef["edges"][string]["to"];

// An edge declares one target list for all sources, or one per source kind.
function isTargetList(
  targets: EdgeTargets,
): targets is ReadonlyArray<NodeType> {
  return Array.isArray(targets);
}

// Where a scope can save replies, which is no part of what it serves.
export const keepsReplies = ({ nodes }: GraphDef): boolean =>
  Object.entries(replayNodes).every(
    ([kind, { type }]) => nodes[kind]?.type === type,
  );

const SUBCLASS = "subClassOf";

// The kinds each kind is declared a direct subclass of.
function superclasses(
  graph: GraphDef,
): ReadonlyMap<string, ReadonlyArray<string>> {
  const found = new Map<string, string[]>();
  for (const { metaEdge, from, to } of graph.ontology) {
    if (metaEdge.name !== SUBCLASS) continue;
    const [child, parent] = [from, to].map((end) =>
      typeof end === "string" ? end : end.kind,
    );
    if (child === undefined || parent === undefined) continue;
    found.set(child, [...(found.get(child) ?? []), parent]);
  }
  return found;
}

// The kinds a scope serves, and the endpoints of each edge kind among them.
export function exposureOf(
  graph: GraphDef,
  kinds: ReadonlyArray<string> | undefined,
): Exposure {
  const own = keepsReplies(graph) ? Object.keys(replayNodes) : [];
  const known = new Set(
    [...Object.keys(graph.nodes), ...Object.keys(graph.edges)].filter(
      (kind) => !own.includes(kind),
    ),
  );
  const unknown = kinds?.find((kind) => !known.has(kind));
  if (unknown !== undefined)
    throw new ValidationError(`The graph has no node or edge kind ${unknown}`);
  const exposed = new Set(kinds ?? known);
  const unnamed = [...exposed].find(
    (kind) => !localNameSchema.safeParse(kind).success || isReservedId(kind),
  );
  if (unnamed !== undefined)
    throw new ValidationError(`Kind ${unnamed} cannot name a BDP type`);
  const shared = Object.keys(graph.edges).find(
    (kind) => exposed.has(kind) && Object.hasOwn(graph.nodes, kind),
  );
  if (shared !== undefined)
    throw new ValidationError(`${shared} names both a node and an edge kind`);
  const parents = superclasses(graph);
  const isA = (kind: string, ancestor: string): boolean =>
    kind === ancestor ||
    (parents.get(kind) ?? []).some((parent) => isA(parent, ancestor));
  // TypeGraph takes a subclass wherever an edge names its superclass.
  const admitted = (declared: string): ReadonlyArray<string> =>
    Object.keys(graph.nodes).filter(
      (kind) => exposed.has(kind) && isA(kind, declared),
    );
  const nodes = Object.entries(graph.nodes)
    .filter(([kind]) => exposed.has(kind))
    .map(([kind, { type, onDelete = "restrict" }]) => {
      const [parent, ...others] = (parents.get(kind) ?? []).filter((name) =>
        exposed.has(name),
      );
      return {
        kind,
        type,
        parent: others.length === 0 ? parent : undefined,
        restricts: onDelete === "restrict",
      };
    });
  const edges = Object.entries(graph.edges)
    .filter(([kind]) => exposed.has(kind))
    .map(([kind, { from, to, type }]) => {
      const pairs = from.flatMap((source) =>
        (isTargetList(to) ? to : (to[source.kind] ?? [])).flatMap((target) =>
          admitted(source.kind).flatMap((start) =>
            admitted(target.kind).map((end) => ({ from: start, to: end })),
          ),
        ),
      );
      return {
        kind,
        schema: type.schema,
        description: type.description,
        pairs: [
          ...new Map(
            pairs.map((pair) => [`${pair.from} ${pair.to}`, pair] as const),
          ).values(),
        ],
      };
    });
  const stranded = edges.find(({ pairs }) => pairs.length === 0);
  if (stranded !== undefined)
    throw new ValidationError(
      `Edge kind ${stranded.kind} connects no exposed node kinds`,
    );
  return { nodes, edges };
}

export const SOURCE = "source";
export const TARGET = "target";
const ENDPOINTS = [
  [SOURCE, "from"],
  [TARGET, "to"],
] as const;
const ANY_BEAD = "model.Bead";

// The nearest kind every one of these is, or is declared here to refine.
function commonKind(
  kinds: ReadonlyArray<string>,
  refines: ReadonlyMap<string, string>,
): string | undefined {
  const lineage = (kind: string): ReadonlyArray<string> => {
    const parent = refines.get(kind);
    return parent === undefined ? [kind] : [kind, ...lineage(parent)];
  };
  const [first, ...others] = kinds.map(lineage);
  return first?.find((kind) => others.every((other) => other.includes(kind)));
}

// `refines` names the parent of each node kind that can be read as one.
export function packageOf(
  identity: PackageIdentity,
  input: Readonly<{
    exposure: Exposure;
    refines: ReadonlyMap<string, string>;
  }>,
): Distribution {
  const { name, authority, version } = identity;
  const { exposure, refines } = input;
  const schemas: [string, Declaration][] = [];
  const beadType = (
    kind: string,
    {
      type,
      about,
    }: Readonly<{
      type: Pick<NodeType, "schema">;
      about: string | undefined;
    }>,
  ): Declaration => {
    const { members, schemas: named } = declareKind(kind, type.schema);
    schemas.push(...Object.entries(named));
    return {
      refines: refines.get(kind) ?? ANY_BEAD,
      ...members,
      ...(about === undefined ? {} : { about }),
    };
  };
  const nodes = exposure.nodes.map(
    ({ kind, type }) =>
      [kind, beadType(kind, { type, about: type.description })] as const,
  );
  const edges = exposure.edges.map((edge) => {
    const { kind, schema, description, pairs } = edge;
    const clash = ENDPOINTS.find(([end]) => Object.hasOwn(schema.shape, end));
    if (clash !== undefined)
      throw new ValidationError(
        `Edge kind ${kind} has a ${clash[0]} property, which names an endpoint here`,
      );
    const links = ENDPOINTS.map(([end, side]) => {
      const relationship = `${kind}_${end}`;
      const kinds = [...new Set(pairs.map((pair) => pair[side]))];
      const target = referenceTo(commonKind(kinds, refines) ?? ANY_BEAD);
      schemas.push([
        relationship,
        {
          refines: "model.Relationship",
          properties: {
            source: { ...referenceTo(kind), access: "computed" },
            target,
          },
        },
      ]);
      return [
        end,
        { ...target, $metadata: { "extern.bdp.relationship": relationship } },
      ] as const;
    });
    const type = beadType(kind, { type: { schema }, about: description });
    return [
      kind,
      {
        ...type,
        properties: { ...Object.fromEntries(links), ...type.properties },
      },
    ] as const;
  });
  const distribution = parseWith(distributionSchema, {
    package: name,
    version,
    ...(authority === undefined ? {} : { authority }),
    imports: { model: { authority: MODEL, version: SET1_VERSION } },
    beadTypes: Object.fromEntries<Declaration>([...nodes, ...edges]),
    ...(schemas.length === 0 ?
      {}
    : { beadSchemas: Object.fromEntries(schemas) }),
  });
  if (!distribution.ok) throw new ValidationError(distribution.error);
  return distribution.value;
}

const referenceTo = (type: string): Declaration => ({
  type: "ref",
  arguments: [{ type }],
});

// Every edge kind goes with an endpoint whose kind TypeGraph deletes along with
// its edges. An endpoint that restricts keeps them, and they block it.
export function retirementOf({
  nodes,
  edges,
}: Exposure): Readonly<Record<string, RetiresWith>> {
  const restricting = new Set(
    nodes.filter(({ restricts }) => restricts).map(({ kind }) => kind),
  );
  const follows: RetiresWith = ({ target }) => !restricting.has(target.type);
  return Object.fromEntries(edges.map(({ kind }) => [kind, follows]));
}
