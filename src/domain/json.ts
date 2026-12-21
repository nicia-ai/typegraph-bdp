import type { JsonValue, Metadata } from "../contracts.ts";
import { compareCodeUnits } from "./compare.ts";

export function isJsonArray(value: unknown): value is ReadonlyArray<JsonValue> {
  return Array.isArray(value);
}

export function isJsonObject(value: JsonValue | undefined): value is Metadata {
  return (
    value !== undefined &&
    value !== null &&
    typeof value === "object" &&
    !isJsonArray(value)
  );
}

// One spelling for every JSON value, so two are equal exactly when theirs are.
export function canonicalJson(value: JsonValue): string {
  if (isJsonArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  return `{${Object.entries(value)
    .toSorted(([left], [right]) => compareCodeUnits(left, right))
    .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
    .join(",")}}`;
}

export const sameJson = (left: JsonValue, right: JsonValue): boolean =>
  canonicalJson(left) === canonicalJson(right);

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

export function toJsonObject(value: object): Metadata {
  const json = toJson(value);
  return isJsonObject(json) ? json : {};
}

// An object with some members set and others, given as undefined, gone.
export const withMembers = (
  value: Metadata,
  members: Readonly<Record<string, JsonValue | undefined>>,
): Metadata => toJsonObject({ ...value, ...members });

export function entry(key: string, value: JsonValue): [string, JsonValue] {
  return [key, value];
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

export const encodePointer = (path: ReadonlyArray<string>): string =>
  path
    .map((key) => `/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`)
    .join("");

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

// A member of a value that may not be an object.
export const memberOf = (
  value: JsonValue | undefined,
  key: string,
): JsonValue | undefined =>
  isJsonObject(value) && Object.hasOwn(value, key) ? value[key] : undefined;

// A copy with one own member set, whatever its name.
export const withMember = (
  value: Metadata,
  key: string,
  member: JsonValue,
): Metadata =>
  Object.fromEntries([
    ...Object.entries(value).map(([name, item]) =>
      entry(name, name === key ? member : item),
    ),
    ...(Object.hasOwn(value, key) ? [] : [entry(key, member)]),
  ]);
