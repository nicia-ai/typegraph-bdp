import type { JsonValue, Metadata, Resource } from "../contracts.ts";
import {
  arrayIndex,
  decodePointer,
  isJsonArray,
  isJsonObject,
} from "./resource-value.ts";

// The include/omit part of a BDP selector. Pointers are RFC 6901 JSON Pointers.
export type ResourceProjection = Readonly<{
  include?: ReadonlyArray<string> | undefined;
  omit?: ReadonlyArray<string> | undefined;
}>;

// A partial representation: the projected members plus the never-dropped `id` and `type`.
export type ProjectedResource = Metadata;

const WHOLE = "whole";
type Selection = typeof WHOLE | Map<string, Selection>;

const KEPT_MEMBERS = new Set(["id", "type"]);

function select(pointers: ReadonlyArray<string>): Selection {
  const root = new Map<string, Selection>();
  for (const pointer of pointers) {
    const path = decodePointer(pointer);
    if (path.length === 0) return WHOLE;
    let node: Selection = root;
    for (const [depth, key] of path.entries()) {
      if (node === WHOLE) break;
      const last = depth === path.length - 1;
      const next: Selection = last ? WHOLE : (node.get(key) ?? new Map());
      if (node.get(key) !== WHOLE) node.set(key, next);
      node = next;
    }
  }
  return root;
}

function toJson(value: unknown): JsonValue | undefined {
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

function entry(key: string, value: JsonValue): [string, JsonValue] {
  return [key, value];
}

function childKey(value: JsonValue, key: string): string | undefined {
  if (isJsonArray(value))
    return arrayIndex(key) === undefined ? undefined : key;
  return isJsonObject(value) && Object.hasOwn(value, key) ? key : undefined;
}

function entriesOf(value: JsonValue): ReadonlyArray<[string, JsonValue]> {
  if (isJsonArray(value))
    return value.map((item, index) => [String(index), item]);
  return isJsonObject(value) ? Object.entries(value) : [];
}

function rebuild(
  source: JsonValue,
  entries: ReadonlyArray<[string, JsonValue]>,
): JsonValue {
  return isJsonArray(source) ?
      entries.map(([, item]) => item)
    : Object.fromEntries(entries);
}

// Included array elements keep their relative order and close up the gaps left by excluded ones.
function include(
  source: JsonValue,
  selection: Selection,
): JsonValue | undefined {
  if (selection === WHOLE) return source;
  const kept = entriesOf(source).flatMap(([key, item]) => {
    const inner = selection.get(key);
    if (inner === undefined || childKey(source, key) === undefined) return [];
    const picked = include(item, inner);
    return picked === undefined ? [] : [entry(key, picked)];
  });
  return kept.length === 0 ? undefined : rebuild(source, kept);
}

// Omitted array indexes name elements of the original array, not of a partly omitted one.
function omit(source: JsonValue, selection: Selection): JsonValue | undefined {
  if (selection === WHOLE) return undefined;
  const kept = entriesOf(source).flatMap(([key, item]) => {
    const inner = selection.get(key);
    if (inner === undefined) return [entry(key, item)];
    const remaining = omit(item, inner);
    return remaining === undefined ? [] : [entry(key, remaining)];
  });
  return rebuild(source, kept);
}

// Applies `include` first and then `omit`. `id` and `type` are never dropped.
export function projectResource(
  resource: Resource,
  projection: ResourceProjection,
): ProjectedResource {
  const document = toJson(resource);
  if (document === undefined || !isJsonObject(document)) return {};
  const included =
    projection.include === undefined ?
      document
    : (include(document, select(projection.include)) ?? {});
  const projected =
    projection.omit === undefined ?
      included
    : (omit(included, select(projection.omit)) ?? {});
  const members = isJsonObject(projected) ? projected : {};
  return Object.fromEntries(
    Object.entries(document).flatMap(([key, value]) => {
      if (KEPT_MEMBERS.has(key)) return [[key, value]];
      const member = members[key];
      return member === undefined ? [] : [[key, member]];
    }),
  );
}
