import {
  DEFAULT_TYPE_MATCH,
  type Filter,
  type JsonValue,
  type Metadata,
  type Resource,
  type ResourceRef,
  type TypeMatch,
  type TypeRef,
} from "../contracts.ts";
import { assertNever } from "../result.ts";
import { isCoreType } from "./authority.ts";
import { compareCodePoints, compareCodeUnits } from "./compare.ts";
import { isJsonArray, isJsonObject } from "./json.ts";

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
  const explicit = filter.map((condition) =>
    condition.kind === "is-type" ?
      { ...condition, match: condition.match ?? DEFAULT_TYPE_MATCH }
    : condition,
  );
  return canonicalJson(toJson(explicit) ?? null);
}

type JsonScalar = string | number | boolean | null;

function isJsonScalar(value: unknown): value is JsonScalar {
  return (
    value === null ||
    typeof value === "boolean" ||
    typeof value === "number" ||
    typeof value === "string"
  );
}

const jsonType = (value: JsonScalar): string =>
  value === null ? "null" : typeof value;

// Orders two scalars of one JSON type: false before true, numbers by value,
// strings by code point.
function compareSameType(left: JsonScalar, right: JsonScalar): number {
  if (typeof left === "number" && typeof right === "number")
    return Math.sign(left - right);
  if (typeof left === "string" && typeof right === "string")
    return compareCodePoints(left, right);
  if (typeof left === "boolean" && typeof right === "boolean")
    return Number(left) - Number(right);
  return 0;
}

const sameJson = (left: JsonValue, right: JsonValue): boolean =>
  canonicalJson(left) === canonicalJson(right);

// Equality is by JSON value, so `1` is not `"1"` and structured values compare
// deeply. An ordering operator matches only a scalar of its operand's JSON
// type; a structured value or another type is no match, and an absent field
// matches nothing.
function compareCondition(
  found: JsonValue | undefined,
  condition: Extract<Filter[number], { kind: "compare" }>,
): boolean {
  if (found === undefined) return false;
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

// No type here is described by a BeadType, so a type's refinement chain is its
// path: within one authority, `issue/task` refines `issue`. A type with no
// authority never refines a Core type, whatever its path. A reference without
// an authority names its path under any authority, and one with an authority
// pins its revision only when it names one.
function isOfType(
  resource: Pick<Resource, "authority" | "type">,
  input: Readonly<{ wanted: TypeRef; match: TypeMatch }>,
): boolean {
  const { wanted, match } = input;
  const pathMatches =
    resource.type === wanted.type ||
    (match === "is-a" &&
      resource.type.startsWith(`${wanted.type}/`) &&
      !(resource.authority === undefined && isCoreType(wanted.type)));
  return (
    pathMatches &&
    (wanted.authority === undefined ||
      namesAuthority({ actual: resource.authority, wanted: wanted.authority }))
  );
}

// An absent scope and a null scope both name the local scope.
function namesAuthority(
  input: Readonly<{ actual: ResourceRef | undefined; wanted: ResourceRef }>,
): boolean {
  const { actual, wanted } = input;
  return (
    actual !== undefined &&
    (actual.scope ?? null) === (wanted.scope ?? null) &&
    actual.id === wanted.id &&
    (wanted.rev === undefined || actual.rev === wanted.rev)
  );
}

export function matchesFilter(resource: Resource, filter: Filter): boolean {
  const document = toJson(resource);
  return filter.every((condition) => {
    switch (condition.kind) {
      case "is-type":
        return isOfType(resource, {
          wanted: condition.type,
          match: condition.match ?? DEFAULT_TYPE_MATCH,
        });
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
