import { createHash } from "node:crypto";

import type { GraphDef, NodeType, Store } from "@nicia-ai/typegraph";
import { z } from "zod";

import { type Fault, type Resource, resourceSchema } from "../contracts.ts";
import { compareCodePoints } from "../domain/compare.ts";
import { pageLimit, pageOf } from "../domain/page.ts";
import { isReservedId } from "../domain/resource-id.ts";
import { canonicalFilter, matchesFilter } from "../domain/resource-value.ts";
import {
  AppError,
  guardLocal,
  guardUpstream,
  ValidationError,
} from "../errors.ts";
import { parseJsonWith } from "../parsing.ts";
import { err, ok, type Result } from "../result.ts";
import type { BdpStore } from "../store.ts";
import {
  nodeTypeDef,
  relationshipTypeDef,
  type TypeDef,
  typePathOf,
} from "./graph-scope/type-defs.ts";

// The package that names every exposed type, and the prefix of its type definitions.
const PACKAGE_ID = "types";
const PACKAGE_TYPE = "package-def";
const TYPE_DEF_TYPE = "type-def";
const BATCH_SIZE = 64;
const semVerPattern = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/u;

// Only reads, which a typed store of any graph offers under these names.
type GraphReader = Pick<Store<GraphDef>, "graph" | "query">;

export type GraphScopeOptions = Readonly<{
  store: GraphReader;
  // The version the package of exposed types declares.
  semVer: string;
  // Whether the store's database runs in this process, which decides how its faults report.
  engine: "embedded" | "server";
  // Node and edge kinds to expose; all of them when absent.
  kinds?: ReadonlyArray<string>;
}>;

export type GraphScope = Pick<BdpStore, "get" | "list">;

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
type Positioned = Readonly<{ position: string; resource: Resource }>;

const graphRow = z.looseObject({
  id: z.string().min(1),
  meta: z.looseObject({ createdAt: z.iso.datetime() }),
});
const edgeRow = graphRow.extend({
  fromId: z.string().min(1),
  toId: z.string().min(1),
});
const ROW_ENVELOPE = new Set([
  "id",
  "kind",
  "meta",
  "fromKind",
  "fromId",
  "toKind",
  "toId",
]);

// Unsigned: a cursor names where a read resumes, which a caller could ask for anyway.
const cursorSchema = z
  .strictObject({
    selection: z.string(),
    section: z.string(),
    after: z.string(),
  })
  .readonly();
type Cursor = z.infer<typeof cursorSchema>;

function encodeCursor(cursor: Cursor): string {
  return Buffer.from(JSON.stringify(cursor)).toString("base64url");
}

function decodeCursor(token: string, selection: string): Result<Cursor, Fault> {
  const parsed =
    /^[\w-]+$/u.test(token) ?
      parseJsonWith(
        Buffer.from(token, "base64url").toString("utf8"),
        cursorSchema,
      )
    : undefined;
  if (parsed?.ok !== true)
    return err({ code: "invalid-parameter", detail: "Malformed cursor" });
  return parsed.value.selection === selection ?
      ok(parsed.value)
    : err({
        code: "invalid-parameter",
        detail: "Cursor is invalid for this selection",
      });
}

function project(input: unknown): Resource {
  const resource = resourceSchema.safeParse(input);
  if (!resource.success)
    throw new AppError(
      "internal",
      "A graph record could not be projected as a BDP resource",
      { cause: resource.error },
    );
  return resource.data;
}

function bodyOf(row: Readonly<Record<string, unknown>>): object {
  return Object.fromEntries(
    Object.entries(row).filter(([name]) => !ROW_ENVELOPE.has(name)),
  );
}

function intrinsic(
  input: Readonly<{
    id: string;
    type: string;
    body: object;
    description?: string | undefined;
  }>,
): Resource {
  const { description, ...resource } = input;
  return project({
    ...resource,
    id: { id: input.id },
    storageClass: "intrinsic",
    ...(description === undefined ? {} : { metadata: { description } }),
  });
}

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
  const authority = { id: PACKAGE_ID } as const;

  const typeDefs: ReadonlyArray<
    Readonly<{ path: string; def: TypeDef; description: string | undefined }>
  > = [
    ...exposure.nodes.map(({ kind, type }) => ({
      path: pathOf(kind),
      def: nodeTypeDef({ kind, shape: type.schema.shape }),
      description: type.description,
    })),
    ...exposure.edges.map(({ kind, schema, description, pairs }) => ({
      path: pathOf(kind),
      def: relationshipTypeDef({
        kind,
        shape: schema.shape,
        sources: pairs.map((pair) => pathOf(pair.from)),
        targets: pairs.map((pair) => pathOf(pair.to)),
      }),
      description,
    })),
  ];
  const elements = typeDefs.map(
    ({ path, def, description }) =>
      [
        path,
        intrinsic({
          id: `${PACKAGE_ID}/${path}`,
          type: TYPE_DEF_TYPE,
          body: def,
          description,
        }),
      ] as const,
  );
  const typeResources = elements.map(([, resource]) => resource);
  const packageResource = intrinsic({
    id: PACKAGE_ID,
    type: PACKAGE_TYPE,
    body: { semVer, elements: Object.fromEntries(elements) },
  });
  const fixed = new Map(
    [packageResource, ...typeResources].map((resource) => [
      resource.id.id,
      resource,
    ]),
  );
  const probe = (path: string): Resource =>
    project({ id: { id: path }, type: path, body: {} });
  const sections: ReadonlyArray<Section> = [
    {
      source: "types" as const,
      key: PACKAGE_ID,
      resources: [...fixed.values()].toSorted((left, right) =>
        compareCodePoints(left.id.id, right.id.id),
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
  ].toSorted((left, right) => compareCodePoints(left.key, right.key));

  const read = <T>(run: () => Promise<T>): Promise<T> =>
    options.engine === "server" ?
      guardUpstream("TypeGraph graph read", run)
    : guardLocal("TypeGraph graph read", run);

  function nodeResource(path: string, row: unknown): Positioned {
    const { id, meta, ...rest } = graphRow.parse(row);
    return {
      position: id,
      resource: project({
        id: { id: `${path}/${id}` },
        type: path,
        authority,
        body: bodyOf(rest),
        createdAt: meta.createdAt,
      }),
    };
  }

  function edgeResource(
    section: Extract<Section, { source: "edge" }>,
    row: unknown,
  ): Positioned {
    const { id, meta, fromId, toId, ...rest } = edgeRow.parse(row);
    return {
      position: id,
      resource: project({
        id: { id: `${section.path}/${id}` },
        type: section.path,
        authority,
        body: {
          source: { id: `${section.from.path}/${fromId}` },
          target: { id: `${section.to.path}/${toId}` },
          ...bodyOf(rest),
        },
        createdAt: meta.createdAt,
      }),
    };
  }

  // Records of one section with ids above `after`, or the one with id `at`, in id order.
  async function readSection(
    section: Exclude<Section, { source: "types" }>,
    bounds: Readonly<{ after: string; limit: number } | { at: string }>,
  ): Promise<ReadonlyArray<Positioned>> {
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
      return rows.map((row) => nodeResource(section.path, row));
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
    return rows.map((row) => edgeResource(section, row));
  }

  function rowsAfter(
    section: Section,
    after: string,
    limit: number,
  ): Promise<ReadonlyArray<Positioned>> {
    if (section.source !== "types")
      return readSection(section, { after, limit });
    return Promise.resolve(
      section.resources
        .filter((resource) => compareCodePoints(resource.id.id, after) > 0)
        .map((resource) => ({ position: resource.id.id, resource })),
    );
  }

  return {
    async get({ id, revision }) {
      if (revision !== undefined)
        return err({
          code: "invalid-parameter",
          detail: "This scope is unversioned.",
        });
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
      const found = matches.flat()[0];
      return found === undefined ?
          err({ code: "resource-not-found" })
        : ok(found.resource);
    },

    async list({ after, limit, where = [] }) {
      const count = pageLimit(limit);
      if (!count.ok) return count;
      const selection = createHash("sha256")
        .update(canonicalFilter(where))
        .digest("base64url");
      const resume =
        after === undefined ? undefined : decodeCursor(after, selection);
      if (resume?.ok === false) return resume;
      const first =
        resume === undefined ? 0 : (
          sections.findIndex(({ key }) => key === resume.value.section)
        );
      if (first < 0)
        return err({
          code: "invalid-parameter",
          detail: "Cursor names no section of this scope",
        });
      const typeConditions = where.filter(({ kind }) => kind === "is-type");
      // Rows that only the type filter selects need no more than the page asks for.
      const filtersRows = typeConditions.length < where.length;
      const rows: (Positioned & Readonly<{ section: string }>)[] = [];
      for (const [index, section] of sections.slice(first).entries()) {
        if (rows.length > count.value) break;
        if (
          section.source !== "types" &&
          !matchesFilter(section.probe, typeConditions)
        )
          continue;
        let position = index === 0 ? (resume?.value.after ?? "") : "";
        let exhausted = false;
        while (!exhausted && rows.length <= count.value) {
          const size =
            filtersRows ? BATCH_SIZE : (
              Math.min(BATCH_SIZE, count.value + 1 - rows.length)
            );
          const batch = await rowsAfter(section, position, size);
          for (const row of batch) {
            position = row.position;
            if (matchesFilter(row.resource, where))
              rows.push({ ...row, section: section.key });
            if (rows.length > count.value) break;
          }
          exhausted = section.source === "types" || batch.length < size;
        }
      }
      return ok(
        pageOf({
          rows,
          limit: count.value,
          item: (row) => row.resource,
          encode: (last) =>
            encodeCursor({
              selection,
              section: last.section,
              after: last.position,
            }),
        }),
      );
    },
  };
}
