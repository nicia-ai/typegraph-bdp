import type {
  Fault,
  JsonValue,
  LiveResource,
  STDLIB_REASONS,
} from "../contracts.ts";
import type {
  Condition,
  EdgeDirection,
  Filter,
  QueryExpr,
} from "../contracts/conditions.ts";
import { DEFAULT_TYPE_MATCH } from "../contracts/conditions.ts";
import { assertNever, err, ok, type Result } from "../result.ts";
import { compareCodePoints } from "./compare.ts";
import { isJsonArray, sameJson, toJson, valueAt } from "./json.ts";
import type { Catalog } from "./packages/catalog.ts";
import { passesTypeTest, resolveTypeTest } from "./packages/resolution.ts";
import { compileGlob, compileRegex } from "./pattern.ts";

// One predicate language, for Core filters, write guards and Stdlib queries. A
// predicate compiles before any resource is read, so a malformed branch is
// refused even where the result would not depend on it.

export type ResourceTest = (resource: LiveResource) => boolean;

// The visible neighbors of a resource along a declared reference path.
export type Neighbors = (
  input: Readonly<{ id: string; edge: string; direction: EdgeDirection }>,
) => ReadonlyArray<LiveResource>;
export type QueryTest = (
  resource: LiveResource,
  neighbors: Neighbors,
) => boolean;

type StdlibReason = (typeof STDLIB_REASONS)[number];

const refuse = (
  detail: string,
  stdlibReason: StdlibReason = "malformed-query",
): Result<never, Fault> =>
  err({ code: "invalid-parameter", detail, stdlibReason });

type JsonScalar = string | number | boolean | null;

const isJsonScalar = (value: JsonValue | undefined): value is JsonScalar =>
  value === null ||
  typeof value === "boolean" ||
  typeof value === "number" ||
  typeof value === "string";

const jsonType = (value: JsonScalar): string =>
  value === null ? "null" : typeof value;

// Orders two scalars of one JSON type: false before true, numbers by value,
// strings by code point.
export function compareSameType(left: JsonScalar, right: JsonScalar): number {
  if (typeof left === "number" && typeof right === "number")
    return Math.sign(left - right);
  if (typeof left === "string" && typeof right === "string")
    return compareCodePoints(left, right);
  if (typeof left === "boolean" && typeof right === "boolean")
    return Number(left) - Number(right);
  return 0;
}

type Comparison = Extract<Condition, { kind: "compare" }>;

// Equality is by JSON value, so `1` is not `"1"` and structured values compare
// deeply. An ordering operator matches only a scalar of its operand's type.
function compares(found: JsonValue, condition: Comparison): boolean {
  const { op, value } = condition;
  switch (op) {
    case "eq":
      return sameJson(found, value);
    case "ne":
      return !sameJson(found, value);
    case "in":
      return isJsonArray(value) && value.some((item) => sameJson(found, item));
    case "lt":
    case "le":
    case "gt":
    case "ge": {
      if (
        !isJsonScalar(found) ||
        !isJsonScalar(value) ||
        jsonType(found) !== jsonType(value)
      )
        return false;
      const order = compareSameType(found, value);
      if (op === "lt") return order < 0;
      if (op === "le") return order <= 0;
      return op === "gt" ? order > 0 : order >= 0;
    }
    default:
      return assertNever(op);
  }
}

// Tests a field's value. An absent field fails every test but `missing`.
const onField =
  (
    field: ReadonlyArray<string>,
    test: (found: JsonValue) => boolean,
  ): ResourceTest =>
  (resource) => {
    const found = valueAt(toJson(resource), field);
    return found !== undefined && test(found);
  };

function compileMatch(
  condition: Extract<Condition, { kind: "matches" }>,
): Result<ResourceTest, Fault> {
  const { field, pattern, using } = condition;
  const compiled =
    using === "substring" ? ok((text: string) => text.includes(pattern))
    : using === "glob" ? compileGlob(pattern)
    : compileRegex(pattern);
  return compiled.ok ?
      ok(
        onField(
          field,
          (found) => typeof found === "string" && compiled.value(found),
        ),
      )
    : refuse(compiled.error);
}

function compileCondition(
  catalog: Catalog,
  condition: Condition,
): Result<ResourceTest, Fault> {
  switch (condition.kind) {
    case "compare":
      return ok(
        onField(condition.field, (found) => compares(found, condition)),
      );
    case "matches":
      return compileMatch(condition);
    case "has":
      return ok(onField(condition.field, () => true));
    case "missing": {
      const present = onField(condition.field, () => true);
      return ok((resource) => !present(resource));
    }
    case "contains":
    case "excludes": {
      const { kind, value } = condition;
      return ok(
        onField(
          condition.field,
          (found) =>
            isJsonArray(found) &&
            found.some((item) => sameJson(item, value)) ===
              (kind === "contains"),
        ),
      );
    }
    case "contains-any":
      return ok(
        onField(
          condition.field,
          (found) =>
            isJsonArray(found) &&
            found.some((item) =>
              condition.values.some((value) => sameJson(item, value)),
            ),
        ),
      );
    case "is-type": {
      const test = resolveTypeTest(catalog, condition.type);
      if (!test.ok) return refuse(test.error.detail ?? "An invalid type test");
      const match = condition.match ?? DEFAULT_TYPE_MATCH;
      return ok(({ type, authority }) =>
        passesTypeTest({
          catalog,
          type: { type, ...(authority === undefined ? {} : { authority }) },
          test: test.value,
          match,
        }),
      );
    }
    case "not": {
      const inner = compileCondition(catalog, condition.condition);
      return inner.ok ? ok((resource) => !inner.value(resource)) : inner;
    }
    default:
      return assertNever(condition);
  }
}

function every<T, U>(
  items: ReadonlyArray<T>,
  compile: (item: T) => Result<U, Fault>,
): Result<ReadonlyArray<U>, Fault> {
  const compiled: U[] = [];
  for (const item of items) {
    const result = compile(item);
    if (!result.ok) return result;
    compiled.push(result.value);
  }
  return ok(compiled);
}

// All conditions hold. An empty filter matches everything.
export function compileFilter(
  catalog: Catalog,
  filter: Filter,
): Result<ResourceTest, Fault> {
  const tests = every(filter, (condition) =>
    compileCondition(catalog, condition),
  );
  return tests.ok ?
      ok((resource) => tests.value.every((test) => test(resource)))
    : tests;
}

export function compileQuery(
  input: Readonly<{
    catalog: Catalog;
    expr: QueryExpr;
    edges: ReadonlySet<string>;
  }>,
): Result<QueryTest, Fault> {
  const { catalog, expr, edges } = input;
  switch (expr.kind) {
    case "all":
    case "any": {
      const tests = every(expr.of, (item) =>
        compileQuery({ ...input, expr: item }),
      );
      if (!tests.ok) return tests;
      return ok((resource, neighbors) =>
        expr.kind === "all" ?
          tests.value.every((test) => test(resource, neighbors))
        : tests.value.some((test) => test(resource, neighbors)),
      );
    }
    case "not": {
      const inner = compileQuery({ ...input, expr: expr.expr });
      return inner.ok ?
          ok((resource, neighbors) => !inner.value(resource, neighbors))
        : inner;
    }
    case "cond":
      return compileCondition(catalog, expr.condition);
    case "via": {
      const { edge, direction = "out", where } = expr;
      if (!edges.has(edge))
        return refuse(
          `No installed type declares the reference path ${edge}`,
          "query-capability-unsupported",
        );
      const inner =
        where === undefined ?
          ok<QueryTest>(() => true)
        : compileQuery({ ...input, expr: where });
      return inner.ok ?
          ok((resource, neighbors) =>
            neighbors({ id: resource.id.id, edge, direction }).some(
              (neighbor) => inner.value(neighbor, neighbors),
            ),
          )
        : inner;
    }
    default:
      return assertNever(expr);
  }
}
