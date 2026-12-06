import type { Filter, JsonValue, Metadata, Resource } from "../contracts.ts";
import { assertNever } from "../result.ts";
import { compareCodeUnits } from "./compare.ts";

export function isJsonArray(value: unknown): value is ReadonlyArray<JsonValue> {
  return Array.isArray(value);
}

export function canonicalJson(value: JsonValue): string {
  if (isJsonArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  return `{${Object.entries(value)
    .toSorted(([left], [right]) => compareCodeUnits(left, right))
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

// A typed value as the JSON it serializes to: members holding undefined are
// absent, as in its representation.
export function toJson(value: unknown): JsonValue | undefined {
  if (
    value === null ||
    typeof value === "boolean" ||
    typeof value === "string" ||
    (typeof value === "number" && Number.isFinite(value))
  )
    return value;
  if (Array.isArray(value)) return value.map((item) => toJson(item) ?? null);
  if (typeof value !== "object") return undefined;
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, item]) => {
      const json = toJson(item);
      return json === undefined ? [] : [entry(key, json)];
    }),
  );
}

export function entry(key: string, value: JsonValue): [string, JsonValue] {
  return [key, value];
}

// The value one pointer token names: an own object member or an array element.
export function childOf(value: JsonValue, key: string): JsonValue | undefined {
  if (isJsonArray(value)) {
    const index = arrayIndex(key);
    return index === undefined ? undefined : value[index];
  }
  return isJsonObject(value) && Object.hasOwn(value, key) ?
      value[key]
    : undefined;
}

export function valueAt(
  value: JsonValue | undefined,
  path: ReadonlyArray<string>,
): JsonValue | undefined {
  return path.reduce<JsonValue | undefined>(
    (parent, key) => (parent === undefined ? undefined : childOf(parent, key)),
    value,
  );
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
  const order = compareCodeUnits(actual, target);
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
  const document = toJson(resource);
  return filter.every((condition) => {
    switch (condition.kind) {
      case "is-type":
        return (
          resource.type === condition.type ||
          (condition.match !== "exact" &&
            resource.type.startsWith(`${condition.type}/`))
        );
      case "has":
        return valueAt(document, condition.field) !== undefined;
      case "missing":
        return valueAt(document, condition.field) === undefined;
      case "compare":
        return compareCondition(valueAt(document, condition.field), condition);
      default:
        return assertNever(condition);
    }
  });
}

export function isJsonObject(value: JsonValue): value is Metadata {
  return value !== null && typeof value === "object" && !isJsonArray(value);
}
