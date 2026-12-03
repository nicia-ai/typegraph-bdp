import type { Filter, JsonValue, Metadata, Resource } from "../contracts.ts";
import { assertNever } from "../result.ts";
import { compareCodePoints } from "./compare.ts";

export function isJsonArray(value: unknown): value is ReadonlyArray<JsonValue> {
  return Array.isArray(value);
}

export function canonicalJson(value: JsonValue): string {
  if (isJsonArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  return `{${Object.entries(value)
    .toSorted(([left], [right]) => compareCodePoints(left, right))
    .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
    .join(",")}}`;
}

export function arrayIndex(key: string): number | undefined {
  if (!/^(?:0|[1-9]\d*)$/u.test(key)) return undefined;
  const index = Number(key);
  return Number.isSafeInteger(index) ? index : undefined;
}

// The root pointer "" addresses the whole document and decodes to no keys.
export function decodePointer(pointer: string): string[] {
  if (pointer === "") return [];
  return pointer
    .slice(1)
    .split("/")
    .map((key) => key.replaceAll("~1", "/").replaceAll("~0", "~"));
}

function ownMember(value: unknown, key: string): unknown {
  if (Array.isArray(value) && arrayIndex(key) === undefined) return undefined;
  if (typeof value !== "object" || value === null || !Object.hasOwn(value, key))
    return undefined;
  return Reflect.get(value, key);
}

export function writableDocument(
  resource: Pick<Resource, "authority" | "body" | "metadata" | "type">,
): Metadata {
  const { authority, body, metadata, type } = resource;
  return {
    type,
    body,
    ...(authority === undefined ?
      {}
    : {
        authority: {
          id: authority.id,
          ...(authority.scope === undefined ? {} : { scope: authority.scope }),
          ...(authority.rev === undefined ? {} : { rev: authority.rev }),
        },
      }),
    ...(metadata === undefined ? {} : { metadata }),
  };
}

// Equality uses BDP scope semantics. Patch pointers still see the representation
// exactly as returned by get, including an explicitly null local scope.
export function canonicalWritable(
  resource: Pick<Resource, "authority" | "body" | "metadata" | "type">,
): string {
  if (resource.authority?.scope !== null)
    return canonicalJson(writableDocument(resource));
  const { scope: _local, ...authority } = resource.authority;
  return canonicalJson(writableDocument({ ...resource, authority }));
}

export function canonicalFilter(filter: Filter): string {
  return canonicalJson(
    filter.map((condition) =>
      condition.kind === "is-type" ?
        { ...condition, match: condition.match ?? "prefix" }
      : condition,
    ),
  );
}

function memberAt(value: Resource, path: ReadonlyArray<string>): unknown {
  return path.reduce<unknown>(ownMember, value);
}

function scalarText(value: unknown): string | undefined {
  if (value === null) return "null";
  if (
    typeof value === "number" ||
    typeof value === "boolean" ||
    typeof value === "string"
  )
    return String(value);
  return undefined;
}

function compareCondition(
  found: unknown,
  condition: Extract<Filter[number], { kind: "compare" }>,
): boolean {
  const actual = scalarText(found);
  if (actual === undefined) return false;
  if (condition.op === "in") {
    return (
      isJsonArray(condition.value) &&
      condition.value.some((item) => scalarText(item) === actual)
    );
  }
  const target = scalarText(condition.value);
  if (target === undefined) return false;
  const order = compareCodePoints(actual, target);
  switch (condition.op) {
    case "eq":
      return order === 0;
    case "ne":
      return order !== 0;
    case "lt":
      return order < 0;
    case "le":
      return order <= 0;
    case "gt":
      return order > 0;
    case "ge":
      return order >= 0;
    default:
      return assertNever(condition.op);
  }
}

export function matchesFilter(resource: Resource, filter: Filter): boolean {
  return filter.every((condition) => {
    switch (condition.kind) {
      case "is-type":
        return (
          resource.type === condition.type ||
          (condition.match !== "exact" &&
            resource.type.startsWith(`${condition.type}/`))
        );
      case "has":
        return memberAt(resource, condition.field) !== undefined;
      case "missing":
        return memberAt(resource, condition.field) === undefined;
      case "compare":
        return compareCondition(memberAt(resource, condition.field), condition);
      default:
        return assertNever(condition);
    }
  });
}

export function isJsonObject(value: JsonValue): value is Metadata {
  return value !== null && typeof value === "object" && !isJsonArray(value);
}
