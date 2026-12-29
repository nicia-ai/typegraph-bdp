import type { Condition, QueryExpr } from "../contracts/conditions.ts";
import { DEFAULT_TYPE_MATCH } from "../contracts/conditions.ts";
import { assertNever } from "../result.ts";
import type { Catalog } from "./packages/catalog.ts";
import { passesTypeTest, resolveTypeTest } from "./packages/resolution.ts";
import { typeKey } from "./packages/schemas.ts";

// The types a query can match, by key, so a store reads no others. Nothing is
// ruled out where the answer is undefined: a query says what it matches, and
// this only what it cannot.
export function candidateTypes(
  catalog: Catalog,
  expr: QueryExpr,
): ReadonlySet<string> | undefined {
  // A neighbor may be of any type, and is looked up among what was read.
  return reachesNeighbors(expr) ? undefined : typesOf(catalog, expr);
}

function reachesNeighbors(expr: QueryExpr): boolean {
  switch (expr.kind) {
    case "all":
    case "any":
      return expr.of.some(reachesNeighbors);
    case "not":
      return reachesNeighbors(expr.expr);
    case "cond":
      return false;
    case "via":
      return true;
    default:
      return assertNever(expr);
  }
}

function typesOf(
  catalog: Catalog,
  expr: QueryExpr,
): ReadonlySet<string> | undefined {
  switch (expr.kind) {
    case "all": {
      const [first, ...others] = expr.of
        .map((item) => typesOf(catalog, item))
        .filter((types) => types !== undefined);
      return first === undefined ? undefined : (
          new Set(
            [...first].filter((key) => others.every((other) => other.has(key))),
          )
        );
    }
    case "any": {
      const branches = expr.of.map((item) => typesOf(catalog, item));
      return branches.includes(undefined) ? undefined : (
          new Set(branches.flatMap((branch) => [...(branch ?? [])]))
        );
    }
    case "cond":
      return typesNamed(catalog, expr.condition);
    case "not":
    case "via":
      return undefined;
    default:
      return assertNever(expr);
  }
}

function typesNamed(
  catalog: Catalog,
  condition: Condition,
): ReadonlySet<string> | undefined {
  if (condition.kind !== "is-type") return undefined;
  const test = resolveTypeTest(catalog, condition.type);
  if (!test.ok) return undefined;
  const { match = DEFAULT_TYPE_MATCH } = condition;
  // The names below an ad hoc one are known only to the store.
  if (match === "is-a" && test.value.type.authority === undefined)
    return undefined;
  return new Set([
    typeKey(test.value.type),
    ...[...catalog.types.values()]
      .filter(({ type }) =>
        passesTypeTest({ catalog, type, test: test.value, match }),
      )
      .map(({ type }) => typeKey(type)),
  ]);
}
