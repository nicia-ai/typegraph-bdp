import { createHash } from "node:crypto";

import type { GraphDef, NodeType, Store } from "@nicia-ai/typegraph";

import type { Fault, Filter, PageCursor, Resource } from "../contracts.ts";
import { anchorFilter } from "../domain/authority.ts";
import { compareCodeUnits } from "../domain/compare.ts";
import { pageOf } from "../domain/page.ts";
import { isReservedId } from "../domain/resource-id.ts";
import { canonicalFilter, matchesFilter } from "../domain/resource-value.ts";
import {
  AppError,
  guardLocal,
  guardUpstream,
  ValidationError,
} from "../errors.ts";
import { scopeBase } from "../http/discovery.ts";
import { err, ok, requireDefined, type Result } from "../result.ts";
import type { UnversionedStore } from "../store.ts";
import { decodeCursor, encodeCursor } from "./graph-scope/cursor.ts";
import {
  edgeRecord,
  intrinsicResource,
  nodeRecord,
  projectResource,
  type ScannedRecord,
} from "./graph-scope/records.ts";
import {
  JSON_SCHEMA_DIALECT,
  nodeTypeSchema,
  relationshipTypeSchema,
  typePathOf,
  type TypeSchema,
} from "./graph-scope/type-schemas.ts";

// The document that defines every exposed type, which each record names as its
// authority, and the prefix under which each type's own schema is served.
const PACKAGE_ID = "types";
const SCHEMA_TYPE = "json-schema";
const BATCH_SIZE = 64;
const semVerPattern = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/u;

// Only reads, which a typed store of any graph offers under these names.
type GraphReader = Pick<Store<GraphDef>, "graph" | "query">;

export type GraphScopeOptions = Readonly<{
  store: GraphReader;
  // The URL the handler serves this scope at. Every record names the types
  // document under it, so a record's authority stays absolute wherever it goes.
  baseUrl: string | URL;
  // The version the `types` document declares.
  semVer: string;
  // Whether the store's database runs in this process, which decides how its faults report.
  engine: "embedded" | "server";
  // Node and edge kinds to expose; all of them when absent.
  kinds?: ReadonlyArray<string>;
}>;

export type GraphScope = Required<Pick<UnversionedStore, "get" | "enumerate">>;

type Endpoint = Readonly<{ kind: string; path: string }>;
type Section =
  | Readonly<{
      source: "types";
      key: string;
      resources: ReadonlyArray<Resource>;
    }>
  | Readonly<{
      source: "node";
      key: string;
      path: string;
      kind: string;
      probe: Resource;
    }>
  | Readonly<{
      source: "edge";
      key: string;
      path: string;
      kind: string;
      from: Endpoint;
      to: Endpoint;
      probe: Resource;
    }>;
type Listed = Readonly<{
  position: string;
  resource: Resource;
  section: string;
}>;

type Exposure = Readonly<{
  nodes: ReadonlyArray<Readonly<{ kind: string; type: NodeType }>>;
  edges: ReadonlyArray<
    Readonly<{
      kind: string;
      schema: NodeType["schema"];
      description: string | undefined;
      pairs: ReadonlyArray<Readonly<{ from: string; to: string }>>;
    }>
  >;
}>;

type EdgeTargets = GraphDef["edges"][string]["to"];

// An edge declares one target list for all sources, or one per source kind.
function isTargetList(
  targets: EdgeTargets,
): targets is ReadonlyArray<NodeType> {
  return Array.isArray(targets);
}

function exposureOf(
  graph: GraphDef,
  kinds: ReadonlyArray<string> | undefined,
): Exposure {
  const known = new Set([
    ...Object.keys(graph.nodes),
    ...Object.keys(graph.edges),
  ]);
  const unknown = kinds?.find((kind) => !known.has(kind));
  if (unknown !== undefined)
    throw new ValidationError(`The graph has no node or edge kind ${unknown}`);
  const exposed = new Set(kinds ?? known);
  const nodes = Object.entries(graph.nodes)
    .filter(([kind]) => exposed.has(kind))
    .map(([kind, registration]) => ({ kind, type: registration.type }));
  const edges = Object.entries(graph.edges)
    .filter(([kind]) => exposed.has(kind))
    .map(([kind, registration]) => {
      const { to } = registration;
      const targetsOf = (source: string): ReadonlyArray<NodeType> =>
        isTargetList(to) ? to : (to[source] ?? []);
      const pairs = registration.from
        .flatMap((source) =>
          targetsOf(source.kind).map((target) => ({
            from: source.kind,
            to: target.kind,
          })),
        )
        .filter((pair) => exposed.has(pair.from) && exposed.has(pair.to));
      return {
        kind,
        schema: registration.type.schema,
        description: registration.type.description,
        pairs,
      };
    });
  const stranded = edges.find(({ pairs }) => pairs.length === 0);
  if (stranded !== undefined)
    throw new ValidationError(
      `Edge kind ${stranded.kind} connects no exposed node kinds`,
    );
  return { nodes, edges };
}

function pathsOf(exposure: Exposure): ReadonlyMap<string, string> {
  const paths = new Map<string, string>();
  for (const { kind } of [...exposure.nodes, ...exposure.edges]) {
    const path = typePathOf(kind);
    const holder = [...paths].find(([, taken]) => taken === path)?.[0];
    if (holder !== undefined)
      throw new ValidationError(
        `Kinds ${holder} and ${kind} share the type path ${path}`,
      );
    if (path === PACKAGE_ID || isReservedId(path))
      throw new ValidationError(
        `Kind ${kind} would claim the reserved path ${path}`,
      );
    paths.set(kind, path);
  }
  return paths;
}

export function createGraphScope(options: GraphScopeOptions): GraphScope {
  const { store, semVer } = options;
  if (!semVerPattern.test(semVer))
    throw new ValidationError(`${semVer} is not a semantic version`);
  const exposure = exposureOf(store.graph, options.kinds);
  const paths = pathsOf(exposure);
  const pathOf = (kind: string): string => {
    const path = paths.get(kind);
    if (path === undefined)
      throw new AppError("internal", `Kind ${kind} is not exposed`);
    return path;
  };
  const authority = {
    scope: scopeBase(options.baseUrl).href,
    id: PACKAGE_ID,
  } as const;

  const typeSchemas: ReadonlyArray<
    Readonly<{
      path: string;
      schema: TypeSchema;
      description: string | undefined;
    }>
  > = [
    ...exposure.nodes.map(({ kind, type }) => ({
      path: pathOf(kind),
      schema: nodeTypeSchema({ kind, schema: type.schema }),
      description: type.description,
    })),
    ...exposure.edges.map(({ kind, schema, description, pairs }) => ({
      path: pathOf(kind),
      schema: relationshipTypeSchema({
        kind,
        schema,
        sources: pairs.map((pair) => pathOf(pair.from)),
        targets: pairs.map((pair) => pathOf(pair.to)),
      }),
      description,
    })),
  ];
  const typeResources = typeSchemas.map(({ path, schema, description }) =>
    intrinsicResource({
      id: `${PACKAGE_ID}/${path}`,
      type: SCHEMA_TYPE,
      body: { $schema: JSON_SCHEMA_DIALECT, ...schema },
      metadata: description === undefined ? undefined : { description },
    }),
  );
  const packageResource = intrinsicResource({
    id: PACKAGE_ID,
    type: SCHEMA_TYPE,
    body: {
      $schema: JSON_SCHEMA_DIALECT,
      $defs: Object.fromEntries(
        typeSchemas.map(({ path, schema }) => [path, schema]),
      ),
    },
    metadata: { version: semVer },
  });
  const fixed = new Map(
    [packageResource, ...typeResources].map((resource) => [
      resource.id.id,
      resource,
    ]),
  );
  const probe = (path: string): Resource =>
    projectResource({ id: { id: path }, type: path, authority, body: {} });
  const sections: ReadonlyArray<Section> = [
    {
      source: "types" as const,
      key: PACKAGE_ID,
      resources: [...fixed.values()].toSorted((left, right) =>
        compareCodeUnits(left.id.id, right.id.id),
      ),
    },
    ...exposure.nodes.map(({ kind }) => {
      const path = pathOf(kind);
      return {
        source: "node" as const,
        key: path,
        path,
        kind,
        probe: probe(path),
      };
    }),
    ...exposure.edges.flatMap(({ kind, pairs }) =>
      pairs.map((pair) => ({
        source: "edge" as const,
        key: `${pathOf(kind)}/${pair.from}/${pair.to}`,
        path: pathOf(kind),
        kind,
        from: { kind: pair.from, path: pathOf(pair.from) },
        to: { kind: pair.to, path: pathOf(pair.to) },
        probe: probe(pathOf(kind)),
      })),
    ),
  ].toSorted((left, right) => compareCodeUnits(left.key, right.key));

  const read = <T>(run: () => Promise<T>): Promise<T> =>
    options.engine === "server" ?
      guardUpstream("TypeGraph graph read", run)
    : guardLocal("TypeGraph graph read", run);

  // Records of one section with ids above `after`, or the one with id `at`, in id order.
  async function readSection(
    section: Exclude<Section, { source: "types" }>,
    bounds: Readonly<{ after: string; limit: number } | { at: string }>,
  ): Promise<ReadonlyArray<ScannedRecord>> {
    const { op, value, limit } =
      "at" in bounds ?
        ({ op: "eq", value: bounds.at, limit: 1 } as const)
      : ({ op: "gt", value: bounds.after, limit: bounds.limit } as const);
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
      return rows.map((row) =>
        nodeRecord({ path: section.path, authority }, row),
      );
    }
    const rows = await read(() =>
      store
        .query()
        .from(section.from.kind, "s")
        .traverse(section.kind, "e")
        .to(section.to.kind, "t")
        .whereEdge("e", (e) => e.id[op](value))
        .orderBy("e", "id", "asc")
        .limit(limit)
        .select(({ e }) => e)
        .execute(),
    );
    return rows.map((row) => edgeRecord({ ...section, authority }, row));
  }

  function rowsAfter(
    section: Section,
    after: string,
    limit: number,
  ): Promise<ReadonlyArray<ScannedRecord>> {
    if (section.source !== "types")
      return readSection(section, { after, limit });
    return Promise.resolve(
      section.resources
        .filter((resource) => compareCodeUnits(resource.id.id, after) > 0)
        .map((resource) => ({ position: resource.id.id, resource })),
    );
  }

  type Start = Readonly<{ first: number; after: string }>;

  function resumeAt(
    input: Readonly<{ after: PageCursor | undefined; selection: string }>,
  ): Result<Start, Fault> {
    if (input.after === undefined) return ok({ first: 0, after: "" });
    const cursor = decodeCursor({
      token: input.after,
      selection: input.selection,
    });
    if (!cursor.ok) return cursor;
    const first = sections.findIndex(({ key }) => key === cursor.value.section);
    return first < 0 ?
        err({
          code: "invalid-parameter",
          detail: "Cursor names no section of this scope",
        })
      : ok({ first, after: cursor.value.after });
  }

  // The records matching `where` from the start onward, in section and id order.
  // A section whose type the filter excludes is never read, and rows only the
  // type filter selects are read no further than the `want` the page needs.
  async function* scan(
    input: Start & Readonly<{ where: Filter; want: number }>,
  ): AsyncGenerator<Listed> {
    const { first, where, want } = input;
    const typeConditions = where.filter(({ kind }) => kind === "is-type");
    const filtersRows = typeConditions.length < where.length;
    let found = 0;
    for (const [index, section] of sections.slice(first).entries()) {
      if (
        section.source !== "types" &&
        !matchesFilter(section.probe, typeConditions)
      )
        continue;
      let position = index === 0 ? input.after : "";
      for (;;) {
        const size =
          filtersRows ? BATCH_SIZE : Math.min(BATCH_SIZE, want - found);
        const batch = await rowsAfter(section, position, size);
        for (const { position: at, resource } of batch) {
          position = at;
          // A cursor resumes after the last listed record, so a page re-reads and
          // skips again any unaddressable record that followed it.
          if (resource === undefined || !matchesFilter(resource, where))
            continue;
          found += 1;
          yield { position: at, resource, section: section.key };
        }
        if (section.source === "types" || batch.length < size) break;
      }
    }
  }

  return {
    async get({ id }) {
      const known = fixed.get(id);
      if (known !== undefined) return ok(known);
      const slash = id.indexOf("/");
      if (slash < 0) return err({ code: "resource-not-found" });
      const path = id.slice(0, slash);
      const at = id.slice(slash + 1);
      const matches = await Promise.all(
        sections.flatMap((section) =>
          section.source === "types" || section.path !== path ?
            []
          : [readSection(section, { at })],
        ),
      );
      const found = matches
        .flat()
        .find((record) => record.resource !== undefined)?.resource;
      return found === undefined ?
          err({ code: "resource-not-found" })
        : ok(found);
    },

    // This scope keeps no snapshots, so a cursor resumes after an identity:
    // a channel's later reads see the records current when they run.
    async enumerate({ after, limit, where: requested = [] }) {
      const where = anchorFilter(requested, authority.scope);
      const selection = createHash("sha256")
        .update(canonicalFilter(where))
        .digest("base64url");
      const resume = resumeAt({ after, selection });
      if (!resume.ok) return resume;
      const rows: Listed[] = [];
      for await (const row of scan({
        ...resume.value,
        where,
        want: limit + 1,
      })) {
        rows.push(row);
        if (rows.length > limit) break;
      }
      return ok(
        pageOf({
          rows,
          limit,
          item: (row) => row.resource,
          encode: (last) =>
            encodeCursor({
              selection,
              section: last.section,
              after: last.position,
            }),
          origin: encodeCursor({
            selection,
            section: requireDefined(sections[0], "A scope has no sections").key,
            after: "",
          }),
        }),
      );
    },
  };
}
