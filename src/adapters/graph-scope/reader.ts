import type { LiveResource } from "../../contracts.ts";
import { compareCodePoints } from "../../domain/compare.ts";
import type { Origin } from "../../domain/computed.ts";
import { typeKey } from "../../domain/packages/relationships.ts";
import { byId } from "../../domain/sort.ts";
import type { ScopeReader } from "../../engine/workspace.ts";
import { requireDefined } from "../../result.ts";
import type { Exposure } from "./package.ts";
import type { GraphTransaction } from "./port.ts";
import {
  edgeRecord,
  idOf,
  nodeRecord,
  placeOf,
  type RecordType,
  type ScannedRecord,
} from "./records.ts";

// Reads the exposed records of a graph as resources, inside one transaction.

const BATCH_SIZE = 64;
const SCAN_BATCH_SIZE = 500;

// Records of one kind that one query reads: a node kind, or an edge kind
// between one pair of node kinds. No record is in two sections.
type Section = Readonly<{ type: RecordType }> &
  (
    | Readonly<{ source: "node" }>
    | Readonly<{ source: "edge"; from: string; to: string }>
  );
type Group = Readonly<{
  kind: string;
  prefix: string;
  sections: ReadonlyArray<Section>;
}>;

// The kinds a scope serves, in the byte order of their IDs' prefixes.
export type Layout = Readonly<{
  authority: string;
  groups: ReadonlyArray<Group>;
  // The edge kinds that can join a node of each kind.
  joining: (kind: string) => ReadonlyArray<string>;
}>;

export function layoutOf(
  authority: string,
  { nodes, edges }: Exposure,
): Layout {
  const groupOf = (
    kind: string,
    sectionsOf: (type: RecordType) => ReadonlyArray<Section>,
  ): Group => ({
    kind,
    prefix: idOf(kind, ""),
    sections: sectionsOf({ kind, authority }),
  });
  return {
    authority,
    groups: [
      ...nodes.map(({ kind }) =>
        groupOf(kind, (type) => [{ source: "node", type }]),
      ),
      ...edges.map(({ kind, pairs }) =>
        groupOf(kind, (type) =>
          pairs.map((pair) => ({ source: "edge", type, ...pair })),
        ),
      ),
    ].toSorted((left, right) => compareCodePoints(left.prefix, right.prefix)),
    joining: (kind) =>
      edges
        .filter(({ pairs }) =>
          pairs.some(({ from, to }) => from === kind || to === kind),
        )
        .map((edge) => edge.kind),
  };
}

// A section's records with keys above `after`, in key order. A subclass is a
// kind of its own here, so no query expands one.
async function readSection(
  tx: GraphTransaction,
  section: Section,
  { after, limit }: Readonly<{ after: string; limit: number }>,
): Promise<ReadonlyArray<ScannedRecord>> {
  const { type } = section;
  if (section.source === "node") {
    const rows = await tx
      .query()
      .from(type.kind, "n", { expansion: "exact" })
      .whereNode("n", (n) => n.id.gt(after))
      .orderBy("n", "id", "asc")
      .limit(limit)
      .select(({ n }) => n)
      .execute();
    return rows.map((row) => nodeRecord(type, row));
  }
  const { from, to } = section;
  const rows = await tx
    .query()
    .from(from, "s", { expansion: "exact" })
    .traverse(type.kind, "e")
    .to(to, "t", { expansion: "exact" })
    .whereEdge("e", (e) => e.id.gt(after))
    .orderBy("e", "id", "asc")
    .limit(limit)
    .select(({ e }) => ({ ...e, fromKind: from, toKind: to }))
    .execute();
  return rows.map((row) => edgeRecord(type, row));
}

// Up to `want` resources of one kind with keys above `after`, or all of them.
async function readGroup(
  tx: GraphTransaction,
  { sections }: Group,
  input: Readonly<{ after: string; want: number }>,
): Promise<ReadonlyArray<LiveResource>> {
  const { want } = input;
  const limit = Number.isFinite(want) ? BATCH_SIZE : SCAN_BATCH_SIZE;
  const resources: LiveResource[] = [];
  for (const section of sections) {
    let found = 0;
    for (let { after } = input; ;) {
      const batch = await readSection(tx, section, { after, limit });
      for (const { resource } of batch)
        if (resource !== undefined) {
          resources.push(resource);
          found += 1;
        }
      after = batch.at(-1)?.key ?? after;
      if (batch.length < limit || found >= want) break;
    }
  }
  return resources.toSorted(byId).slice(0, want);
}

export async function listAfter(
  tx: GraphTransaction,
  { groups }: Layout,
  { after, limit }: Readonly<{ after: string; limit: number }>,
): Promise<ReadonlyArray<LiveResource>> {
  const found: LiveResource[] = [];
  for (const group of groups) {
    if (found.length >= limit) break;
    const { prefix } = group;
    const inside = after.startsWith(prefix);
    if (!inside && compareCodePoints(after, prefix) > 0) continue;
    found.push(
      ...(await readGroup(tx, group, {
        after: inside ? after.slice(prefix.length) : "",
        want: limit - found.length,
      })),
    );
  }
  return found;
}

export async function readRecord(
  tx: GraphTransaction,
  { groups }: Layout,
  id: string,
): Promise<LiveResource | undefined> {
  const place = placeOf(id);
  const group = groups.find(({ kind }) => kind === place?.kind);
  if (place === undefined || group === undefined) return undefined;
  const { key, kind } = place;
  const node = group.sections.find(({ source }) => source === "node");
  const row = await (
    node === undefined ?
      tx.getEdgeCollection(kind)
    : tx.getNodeCollection(kind))?.getById(key);
  if (row === undefined) return undefined;
  if (node !== undefined) return nodeRecord(node.type, row).resource;
  // An edge that reaches a kind this scope leaves out is left out as well.
  const { type } = requireDefined(group.sections[0], kind);
  const edge = edgeRecord(type, row);
  return (
      group.sections.some(
        (section) =>
          section.source === "edge" &&
          section.from === edge.ends.from.kind &&
          section.to === edge.ends.to.kind,
      )
    ) ?
      edge.resource
    : undefined;
}

export function readerOf(tx: GraphTransaction, layout: Layout): ScopeReader {
  const live: ScopeReader["live"] = async (types) => {
    const found: LiveResource[] = [];
    for (const group of layout.groups)
      if (
        types === undefined ||
        types.has(typeKey({ type: group.kind, authority: layout.authority }))
      )
        found.push(
          ...(await readGroup(tx, group, {
            after: "",
            want: Number.POSITIVE_INFINITY,
          })),
        );
    return found;
  };
  return {
    head: (id) => readRecord(tx, layout, id),
    referrers: async (id) => {
      const place = placeOf(id);
      if (place === undefined) return [];
      const node = { kind: place.kind, id: place.key };
      const owners = new Set<string>();
      for (const kind of layout.joining(node.kind)) {
        const edges = requireDefined(tx.getEdgeCollection(kind), kind);
        for (const row of [
          ...(await edges.findFrom(node)),
          ...(await edges.findTo(node)),
        ])
          owners.add(
            idOf(
              kind,
              edgeRecord({ kind, authority: layout.authority }, row).key,
            ),
          );
      }
      return [...owners];
    },
    live,
    // The graph records when each was created, and nothing about by whom.
    origins: async () =>
      new Map(
        (await live())
          .toSorted((left, right) =>
            compareCodePoints(left.createdAt ?? "", right.createdAt ?? ""),
          )
          .map(({ id }, order): readonly [string, Origin] => [
            id.id,
            { order, provenance: () => undefined },
          ]),
      ),
  };
}
