import type { JsonValue, Metadata, Selector } from "../contracts.ts";
import { decodePointer, entry, isJsonArray, isJsonObject } from "./json.ts";

// The include and omit parts of a BDP selector, applied to one representation.
// Both name locations of the original: a list closes up once, at the end.

const WHOLE = "whole";
type Selection = typeof WHOLE | Map<string, Selection>;
type Marks = Selection | undefined;

const KEPT_MEMBERS: ReadonlySet<string> = new Set(["id", "type"]);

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

const childMarks = (marks: Marks, key: string): Marks =>
  marks === WHOLE || marks === undefined ? marks : marks.get(key);

function entriesOf(value: JsonValue): ReadonlyArray<[string, JsonValue]> {
  if (isJsonArray(value))
    return value.map((item, index) => [String(index), item]);
  return isJsonObject(value) ? Object.entries(value) : [];
}

// What is left of a value. One selected in its own right survives the loss of
// everything inside it, and one only on the way to a selection does not.
function remaining(
  value: JsonValue,
  marks: Readonly<{ included: Marks; omitted: Marks }>,
): JsonValue | undefined {
  const { included, omitted } = marks;
  if (included === undefined || omitted === WHOLE) return undefined;
  if (typeof value !== "object" || value === null)
    return included === WHOLE ? value : undefined;
  const kept = entriesOf(value).flatMap(([key, item]) => {
    const rest = remaining(item, {
      included: childMarks(included, key),
      omitted: childMarks(omitted, key),
    });
    return rest === undefined ? [] : [entry(key, rest)];
  });
  if (kept.length === 0 && included !== WHOLE) return undefined;
  return isJsonArray(value) ?
      kept.map(([, item]) => item)
    : Object.fromEntries(kept);
}

export function projectResource(
  representation: Metadata,
  { include, omit }: Pick<Selector, "include" | "omit">,
): Metadata {
  if (include === undefined && omit === undefined) return representation;
  const rest = remaining(representation, {
    included: include === undefined ? WHOLE : select(include),
    omitted: omit === undefined ? undefined : select(omit),
  });
  const members = isJsonObject(rest) ? rest : {};
  return Object.fromEntries(
    Object.entries(representation).flatMap(([key, value]) => {
      const member = KEPT_MEMBERS.has(key) ? value : members[key];
      return member === undefined ? [] : [entry(key, member)];
    }),
  );
}
