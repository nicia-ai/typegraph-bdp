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
import type { BeadSchema } from "../contracts/model.ts";
import { assertNever, err, ok, type Result } from "../result.ts";
import { compareCodePoints } from "./compare.ts";
import { isJsonArray, sameJson, toJson, valueAt } from "./json.ts";
import type { Catalog } from "./packages/catalog.ts";
import { passesTypeTest, resolveTypeTest } from "./packages/resolution.ts";
import { comparable, declaredAt } from "./packages/value.ts";
import { compileGlob, compileRegex } from "./pattern.ts";
import { installedTypeOf, localized } from "./references.ts";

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

// A field's value, compared under what its resource's type declares there: a
// set has no order, and a reference to this scope may spell the scope out. What
// nothing declares compares as JSON, so `1` is not `"1"`.
type Held = Readonly<{
  value: JsonValue;
  equals: (operand: JsonValue) => boolean;
  items: () => ReadonlyArray<Held>;
}>;

const IDENTITY: BeadSchema = { kind: "ref" };

function heldAt(
  catalog: Catalog,
  resource: LiveResource,
  field: ReadonlyArray<string>,
): Held | undefined {
  const value = valueAt(toJson(resource), field);
  if (value === undefined) return undefined;
  const { schemas } = catalog;
  const declared = (): BeadSchema | undefined => {
    const [root, ...path] = field;
    if (root === "id" && path.length === 0) return IDENTITY;
    const type =
      root === "body" ? installedTypeOf(catalog, resource) : undefined;
    return type === undefined ? undefined : (
        declaredAt(schemas, type.schema, resource.body, path)
      );
  };
  const equals = (operand: JsonValue): boolean => {
    if (sameJson(value, operand)) return true;
    if (isJsonScalar(value) || isJsonScalar(operand)) return false;
    const schema = declared();
    if (schema === undefined) return false;
    const spelled = (item: JsonValue): JsonValue =>
      comparable(schemas, schema, localized(catalog, schema, item));
    return sameJson(spelled(value), spelled(operand));
  };
  const items = (): ReadonlyArray<Held> =>
    isJsonArray(value) ?
      value.flatMap(
        (_item, index) =>
          heldAt(catalog, resource, [...field, String(index)]) ?? [],
      )
    : [];
  return { value, equals, items };
}

// An ordering operator matches only a scalar of its operand's type.
function compares(
  { value: found, equals }: Held,
  condition: Comparison,
): boolean {
  const { op, value } = condition;
  switch (op) {
    case "eq":
      return equals(value);
    case "ne":
      return !equals(value);
    case "in":
      return isJsonArray(value) && value.some(equals);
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
    catalog: Catalog,
    field: ReadonlyArray<string>,
    test: (found: Held) => boolean,
  ): ResourceTest =>
  (resource) => {
    const found = heldAt(catalog, resource, field);
    return found !== undefined && test(found);
  };

function compileMatch(
  catalog: Catalog,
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
          catalog,
          field,
          ({ value }) => typeof value === "string" && compiled.value(value),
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
        onField(catalog, condition.field, (found) =>
          compares(found, condition),
        ),
      );
    case "matches":
      return compileMatch(catalog, condition);
    case "has":
      return ok(onField(catalog, condition.field, () => true));
    case "missing": {
      const present = onField(catalog, condition.field, () => true);
      return ok((resource) => !present(resource));
    }
    case "contains":
    case "excludes": {
      const { kind, value } = condition;
      return ok(
        onField(
          catalog,
          condition.field,
          (found) =>
            isJsonArray(found.value) &&
            found.items().some(({ equals }) => equals(value)) ===
              (kind === "contains"),
        ),
      );
    }
    case "contains-any":
      return ok(
        onField(catalog, condition.field, (found) =>
          found.items().some(({ equals }) => condition.values.some(equals)),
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
