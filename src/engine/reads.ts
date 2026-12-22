import type { z } from "zod";

import {
  type Fault,
  isLive,
  type JsonValue,
  LIMITS,
  type LiveResource,
  type Metadata,
  type ResourceRef,
  type Selector,
} from "../contracts.ts";
import {
  countArgumentsSchema,
  type GraphArguments,
  graphArgumentsSchema,
  groupCountArgumentsSchema,
  listArgumentsSchema,
  queryArgumentsSchema,
  searchArgumentsSchema,
} from "../contracts/calls.ts";
import type { QueryExpr, SortKey } from "../contracts/conditions.ts";
import { candidateTypes } from "../domain/candidates.ts";
import { toJson, toJsonObject, valueAt } from "../domain/json.ts";
import type { Catalog } from "../domain/packages/catalog.ts";
import {
  compileFilter,
  compileQuery,
  type QueryTest,
} from "../domain/predicate.ts";
import { declaredPaths } from "../domain/references.ts";
import { rank } from "../domain/search.ts";
import { projectResource } from "../domain/selector.ts";
import { sortResources } from "../domain/sort.ts";
import { type Edge, neighborsIn, referenceGraph } from "../domain/traversal.ts";
import { parseWith } from "../parsing.ts";
import { err, ok, type Result } from "../result.ts";
import {
  faulted,
  type Implementation,
  type OperationContext,
  type Run,
  type Settlement,
  succeed,
} from "./implementation.ts";
import type { TypeKeys } from "./presenting.ts";
import { walkGraph } from "./walk.ts";

// Core's list and Stdlib's reads. Each compiles its whole predicate before
// dispatch and then reads one snapshot of the current resources.

const invalid = (
  detail: string,
  stdlibReason?: Fault["stdlibReason"],
): Result<never, Fault> =>
  err({
    code: "invalid-parameter",
    detail,
    ...(stdlibReason === undefined ? {} : { stdlibReason }),
  });

// No installed type names an expandable reference, so every name is refused.
function checkSelector(
  selector: Selector | undefined,
): Result<Selector | undefined, Fault> {
  const [expansion] = selector?.expand ?? [];
  return expansion === undefined ?
      ok(selector)
    : invalid(`${expansion} cannot be expanded`);
}

const selected = (
  resource: LiveResource,
  selector: Selector | undefined,
): JsonValue =>
  selector === undefined ?
    toJsonObject(resource)
  : projectResource(resource, selector);

const tooMany = (what: string, maximum: number): Settlement =>
  faulted({
    code: "limit-exceeded",
    detail: `The complete result holds more than ${maximum} ${what}`,
  });

// Delivers every match up to the caller's limit, or a fault in place of a
// result the installed maximum would cut short.
function deliver(
  input: Readonly<{
    matches: ReadonlyArray<LiveResource>;
    sort: ReadonlyArray<SortKey> | undefined;
    limit: number | undefined;
    select: Selector | undefined;
  }>,
): Settlement {
  const { matches, sort = [], limit, select } = input;
  if (limit === undefined && matches.length > LIMITS.resultMaximum)
    return tooMany("resources", LIMITS.resultMaximum);
  return succeed(
    sortResources(matches, sort)
      .slice(0, limit)
      .map((resource) => selected(resource, select)),
  );
}

const withinMaximum = (
  limit: number | undefined,
): Result<number | undefined, Fault> =>
  limit !== undefined && limit > LIMITS.resultMaximum ?
    invalid(`limit is at most ${LIMITS.resultMaximum}`)
  : ok(limit);

type Bounds<T> = Readonly<{
  value: T;
  limit: number | undefined;
  select: Selector | undefined;
}>;

function parseBounded<
  T extends Readonly<{
    limit?: number | undefined;
    select?: Selector | undefined;
  }>,
>(schema: z.ZodType<T>, args: Metadata): Result<Bounds<T>, Fault> {
  const parsed = parseWith(schema, args);
  if (!parsed.ok) return invalid(parsed.error);
  const limit = withinMaximum(parsed.value.limit);
  if (!limit.ok) return limit;
  const select = checkSelector(parsed.value.select);
  return select.ok ?
      ok({ value: parsed.value, limit: limit.value, select: select.value })
    : select;
}

export const list: Implementation = {
  limits: { maxLimit: LIMITS.resultMaximum },
  prepare: ({ arguments: args, catalog }) => {
    const bounded = parseBounded(listArgumentsSchema, args);
    if (!bounded.ok) return bounded;
    const { value, limit, select } = bounded.value;
    const test = compileFilter(catalog, value.where ?? []);
    if (!test.ok) return invalid(test.error.detail ?? "Invalid filter");
    const types = candidateTypes(catalog, {
      kind: "all",
      of: (value.where ?? []).map((condition) => ({ kind: "cond", condition })),
    });
    return ok(async ({ resources }) =>
      deliver({
        matches: (await resources(types)).filter(test.value),
        sort: value.sort,
        // Zero asks for every match, as an omitted limit does.
        limit: limit === 0 ? undefined : limit,
        select,
      }),
    );
  },
};

// A query's test, and the types that can pass it where it rules any out.
type Where = Readonly<{ test: QueryTest; types: TypeKeys | undefined }>;

function compileWhere(
  catalog: Catalog,
  where: QueryExpr = { kind: "all", of: [] },
): Result<Where, Fault> {
  const edges = declaredPaths(catalog);
  const test = compileQuery({ catalog, expr: where, edges });
  return test.ok ?
      ok({ test: test.value, types: candidateTypes(catalog, where) })
    : test;
}

async function matching(
  { catalog, resources }: Pick<OperationContext, "catalog" | "resources">,
  { test, types }: Where,
): Promise<ReadonlyArray<LiveResource>> {
  const read = await resources(types);
  const neighbors = neighborsIn(referenceGraph(catalog, read));
  return read.filter((resource) => test(resource, neighbors));
}

export const query: Implementation = {
  limits: { maxLimit: LIMITS.resultMaximum },
  prepare: ({ arguments: args, catalog }) => {
    const bounded = parseBounded(queryArgumentsSchema, args);
    if (!bounded.ok) return bounded;
    const { value, limit, select } = bounded.value;
    const where = compileWhere(catalog, value.where);
    if (!where.ok) return where;
    return ok(async (context) =>
      deliver({
        matches: await matching(context, where.value),
        sort: value.sort,
        limit,
        select,
      }),
    );
  },
};

export const count: Implementation = {
  limits: {},
  prepare: ({ arguments: args, catalog }) => {
    const parsed = parseWith(countArgumentsSchema, args);
    if (!parsed.ok) return invalid(parsed.error);
    const where = compileWhere(catalog, parsed.value.where);
    if (!where.ok) return where;
    return ok(async (context) =>
      succeed((await matching(context, where.value)).length),
    );
  },
};

type Bucket = { key: JsonValue; count: number };

// The matches of `where` counted by the scalar at one field path.
export const groupCount: Implementation = {
  limits: {},
  prepare: ({ arguments: args, catalog }) => {
    const parsed = parseWith(groupCountArgumentsSchema, args);
    if (!parsed.ok) return invalid(parsed.error);
    const { by } = parsed.value;
    const where = compileWhere(catalog, parsed.value.where);
    if (!where.ok) return where;
    return ok(async (context) => {
      // JSON spells no two distinct scalars alike, and equal numbers the same.
      const buckets = new Map<string, Bucket>();
      for (const resource of await matching(context, where.value)) {
        const key = valueAt(toJson(resource), by) ?? null;
        if (typeof key === "object" && key !== null)
          return faulted({
            code: "invalid-parameter",
            stdlibReason: "query-capability-unsupported",
            detail: `${resource.id.id} holds a collection at ${by.join(".")}, which cannot group`,
          });
        const spelling = JSON.stringify(key);
        const bucket = buckets.get(spelling);
        if (bucket === undefined) buckets.set(spelling, { key, count: 1 });
        else bucket.count += 1;
      }
      return succeed([...buckets.values()]);
    });
  },
};

// A hit is a closed record around a reference, so no selector can expand it.
export const search: Implementation = {
  limits: {
    maxLimit: LIMITS.resultMaximum,
    modes: ["lexical"],
    selector: false,
  },
  prepare: ({ arguments: args, catalog }) => {
    const parsed = parseWith(searchArgumentsSchema, args);
    if (!parsed.ok) return invalid(parsed.error);
    const { text, mode, select } = parsed.value;
    const limit = withinMaximum(parsed.value.limit);
    if (!limit.ok) return limit;
    if (select !== undefined) return invalid("search takes no selector");
    if (mode !== "lexical")
      return invalid(
        `${mode} search is not offered`,
        "search-mode-unsupported",
      );
    const where = compileWhere(catalog, parsed.value.where);
    if (!where.ok) return where;
    return ok(async (context) => {
      const hits = rank(await matching(context, where.value), text);
      if (limit.value === undefined && hits.length > LIMITS.resultMaximum)
        return tooMany("hits", LIMITS.resultMaximum);
      return succeed(
        hits
          .slice(0, limit.value)
          .map(({ resource, score, snippet }) =>
            toJsonObject({ resource: resource.id, score, snippet }),
          ),
      );
    });
  },
};

export const graph: Implementation = {
  limits: {
    maxGraphDepth: LIMITS.graphDepthMaximum,
    maxNodes: LIMITS.graphNodesMaximum,
    maxEdges: LIMITS.graphEdgesMaximum,
  },
  prepare: ({ arguments: args, catalog }) => {
    const parsed = parseWith(graphArgumentsSchema, args);
    if (!parsed.ok) return invalid(parsed.error);
    const { depth, edgeTypes = [], select } = parsed.value;
    if (depth > LIMITS.graphDepthMaximum)
      return invalid(
        `depth is at most ${LIMITS.graphDepthMaximum}`,
        "graph-depth-exceeded",
      );
    const declared = declaredPaths(catalog);
    const undeclared = edgeTypes.find((path) => !declared.has(path));
    if (undeclared !== undefined)
      return invalid(
        `No installed type declares the reference path ${undeclared}`,
        "query-capability-unsupported",
      );
    for (const selector of [
      select,
      parsed.value.rootSelect,
      parsed.value.neighborSelect,
    ]) {
      const checked = checkSelector(selector);
      if (!checked.ok) return checked;
    }
    return ok(runGraph(parsed.value));
  },
};

const runGraph =
  (args: GraphArguments): Run =>
  async (context) => {
    const { select, rootSelect = select, neighborSelect = select } = args;
    const roots: LiveResource[] = [];
    for (const { id } of args.roots) {
      const root = await context.read(id);
      if (root === undefined || !isLive(root))
        return faulted({
          code: root === undefined ? "resource-not-found" : "resource-erased",
          detail: `${id} is not a current resource`,
        });
      roots.push(root);
    }
    const { nodes, edges } = await walkGraph(context, {
      roots,
      maximum: LIMITS.graphNodesMaximum,
      direction: args.direction,
      depth: args.depth,
      edgeTypes: args.edgeTypes,
    });
    if (nodes.length > LIMITS.graphNodesMaximum)
      return tooMany("nodes", LIMITS.graphNodesMaximum);
    if (edges.length > LIMITS.graphEdgesMaximum)
      return tooMany("edges", LIMITS.graphEdgesMaximum);
    const rootIds = new Set(roots.map(({ id }) => id.id));
    return succeed({
      nodes: nodes.map(({ resource, depth }) => {
        const selector =
          rootIds.has(resource.id.id) ? rootSelect : neighborSelect;
        return {
          resource: refJson(resource.id),
          depth,
          ...(selector === undefined ?
            {}
          : { representation: selected(resource, selector) }),
        };
      }),
      edges: edges.map(edgeJson),
    });
  };

const refJson = (ref: ResourceRef): JsonValue => toJson(ref) ?? null;

const edgeJson = ({ pointer, type, source, target }: Edge): JsonValue => ({
  pointer,
  type,
  source: refJson(source),
  target: refJson(target),
});
