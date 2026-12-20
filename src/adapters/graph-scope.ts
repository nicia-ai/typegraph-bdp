import type { GraphDef, Store } from "@nicia-ai/typegraph";

import { LIMITS, type LiveResource } from "../contracts.ts";
import { compareCodePoints } from "../domain/compare.ts";
import { byId } from "../domain/sort.ts";
import { reflect } from "../engine/installation.ts";
import { guardLocal, guardUpstream } from "../errors.ts";
import { err, ok } from "../result.ts";
import type { BdpStore } from "../store.ts";
import {
  exposureOf,
  type PackageIdentity,
  packageOf,
} from "./graph-scope/package.ts";
import {
  edgeRecord,
  nodeRecord,
  type ScannedRecord,
} from "./graph-scope/records.ts";

// Serves any TypeGraph graph as a read-only, unversioned BDP scope. A node or
// edge is the resource `{kind}/{key}`.

const BATCH_SIZE = 64;

const CAPABILITIES = {
  scope: {
    storageClasses: ["durable"],
    revisionModel: "unversioned",
    // A graph may delete a record and create another under its key.
    idModel: "reusable",
  },
  basis: {
    show: {},
    list: { maxLimit: LIMITS.pageMaximum },
    types: {},
    operations: {},
  },
} as const;

// Only reads, which a typed store of any graph offers under these names.
type GraphReader = Pick<Store<GraphDef>, "graph" | "query">;

export type GraphScopeOptions = Readonly<{
  store: GraphReader;
  // How the graph's kinds are published as a package.
  package: PackageIdentity;
  // Whether the store's database runs in this process, which decides how its
  // faults report.
  engine: "embedded" | "server";
  // Node and edge kinds to expose; all of them when absent.
  kinds?: ReadonlyArray<string>;
}>;

// Records of one kind that one query reads: a node kind, or an edge kind
// between one pair of node kinds.
type Section = Readonly<{ kind: string }> &
  (
    | Readonly<{ source: "node" }>
    | Readonly<{ source: "edge"; from: string; to: string }>
  );

type Bounds = Readonly<{ after: string; limit: number } | { at: string }>;

export function createGraphScope(
  options: GraphScopeOptions,
): BdpStore & Required<Pick<BdpStore, "list">> {
  const { store, package: identity, engine, kinds } = options;
  const { authority } = identity;
  const exposure = exposureOf(store.graph, kinds);
  const { catalog, capabilities, descriptors } = reflect({
    capabilities: CAPABILITIES,
    packages: [packageOf(identity, exposure)],
  });
  const reflected = [...descriptors, capabilities];

  // The sections under each ID prefix, in the byte order of those prefixes.
  const groups: ReadonlyArray<
    Readonly<{ prefix: string; sections: ReadonlyArray<Section> }>
  > = [
    ...exposure.nodes.map(({ kind }) => ({
      prefix: `${kind}/`,
      sections: [{ source: "node", kind } as const],
    })),
    ...exposure.edges.map(({ kind, pairs }) => ({
      prefix: `${kind}/`,
      sections: pairs.map(
        (pair) => ({ source: "edge", kind, ...pair }) as const,
      ),
    })),
  ].toSorted((left, right) => compareCodePoints(left.prefix, right.prefix));

  const read = <T>(run: () => Promise<T>): Promise<T> =>
    (engine === "server" ? guardUpstream : guardLocal)(
      "TypeGraph graph read",
      run,
    );

  // A section's records with keys above `after`, or the one with key `at`, in
  // key order.
  async function readSection(
    section: Section,
    bounds: Bounds,
  ): Promise<ReadonlyArray<ScannedRecord>> {
    const { op, value, limit } =
      "at" in bounds ?
        ({ op: "eq", value: bounds.at, limit: 1 } as const)
      : ({ op: "gt", value: bounds.after, limit: bounds.limit } as const);
    const type = { kind: section.kind, authority };
    if (section.source === "node") {
      const rows = await read(() =>
        store
          .query()
          .from(section.kind, "n")
          .whereNode("n", (n) => n.id[op](value))
          .orderBy("n", "id", "asc")
          .limit(limit)
          .select(({ n }) => n)
          .execute(),
      );
      return rows.map((row) => nodeRecord(type, row));
    }
    const rows = await read(() =>
      store
        .query()
        .from(section.from, "s")
        .traverse(section.kind, "e")
        .to(section.to, "t")
        .whereEdge("e", (e) => e.id[op](value))
        .orderBy("e", "id", "asc")
        .limit(limit)
        .select(({ e }) => ({
          ...e,
          fromKind: section.from,
          toKind: section.to,
        }))
        .execute(),
    );
    return rows.map((row) => edgeRecord(type, row));
  }

  // Up to `want` resources of one group with keys above `after`.
  async function readGroup(
    sections: ReadonlyArray<Section>,
    input: Readonly<{ after: string; want: number }>,
  ): Promise<ReadonlyArray<LiveResource>> {
    const bySection = await Promise.all(
      sections.map(async (section) => {
        const found: LiveResource[] = [];
        for (let { after } = input; ;) {
          const batch = await readSection(section, {
            after,
            limit: BATCH_SIZE,
          });
          for (const { resource } of batch)
            if (resource !== undefined) found.push(resource);
          after = batch.at(-1)?.key ?? after;
          if (batch.length < BATCH_SIZE || found.length >= input.want)
            return found;
        }
      }),
    );
    return bySection.flat().toSorted(byId).slice(0, input.want);
  }

  return {
    catalog,
    capabilities,
    descriptors,
    revisionModel: "unversioned",
    async get({ id }) {
      const descriptor = reflected.find((item) => item.id.id === id);
      if (descriptor !== undefined) return ok(descriptor);
      const group = groups.find(({ prefix }) => id.startsWith(prefix));
      if (group === undefined) return err({ code: "resource-not-found" });
      const at = id.slice(group.prefix.length);
      const matches = await Promise.all(
        group.sections.map((section) => readSection(section, { at })),
      );
      const found = matches
        .flat()
        .find(({ resource }) => resource !== undefined)?.resource;
      return found === undefined ?
          err({ code: "resource-not-found" })
        : ok(found);
    },
    async list({ after = "", limit }) {
      const found: LiveResource[] = [];
      for (const { prefix, sections } of groups) {
        if (found.length >= limit) break;
        const inside = after.startsWith(prefix);
        if (!inside && compareCodePoints(after, prefix) > 0) continue;
        found.push(
          ...(await readGroup(sections, {
            after: inside ? after.slice(prefix.length) : "",
            want: limit - found.length,
          })),
        );
      }
      return [
        ...found,
        ...reflected.filter(({ id }) => compareCodePoints(id.id, after) > 0),
      ]
        .toSorted(byId)
        .slice(0, limit);
    },
  };
}
