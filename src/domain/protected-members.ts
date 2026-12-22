import type { Fault, JsonPatch, JsonValue } from "../contracts.ts";
import type { BeadSchema, RecordSchema } from "../contracts/model.ts";
import { err, ok, type Result } from "../result.ts";
import {
  decodePointer,
  isJsonArray,
  isJsonObject,
  memberOf,
  sameJson,
  valueAt,
  withMember,
} from "./json.ts";

// Members only the service writes. A caller can neither assign nor remove one,
// and an edit that leaves one out keeps the stored value.

export type LinkSchemas = (
  link: Extract<BeadSchema, { kind: "link" }>,
) => BeadSchema;

type Scope = Readonly<{ schema: BeadSchema; links: LinkSchemas }>;

const refuse = (at: string): Result<never, Fault> =>
  err({
    code: "validation-failed",
    detail: `${at} is written only by the service`,
  });

function recordOf({ schema, links }: Scope): RecordSchema | undefined {
  const resolved = schema.kind === "link" ? links(schema) : schema;
  return resolved.kind === "record" ? resolved : undefined;
}

const elementOf = (schema: BeadSchema): BeadSchema | undefined =>
  schema.kind === "array" || schema.kind === "set" ? schema.element : undefined;

// Where a value assigns a protected member. An element of a collection that
// matches a stored one carries it along unchanged and assigns nothing.
export function assignedMember(
  input: Scope &
    Readonly<{ value: JsonValue; stored?: JsonValue | undefined; at?: string }>,
): string | undefined {
  const { schema, links, value, stored, at = "" } = input;
  const record = recordOf(input);
  if (record !== undefined && isJsonObject(value)) {
    for (const { name, type, access } of record.properties) {
      const member = memberOf(value, name);
      if (member === undefined) continue;
      if (access !== undefined) return `${at}/${name}`;
      const found = assignedMember({
        schema: type,
        links,
        value: member,
        stored: memberOf(stored, name),
        at: `${at}/${name}`,
      });
      if (found !== undefined) return found;
    }
    return undefined;
  }
  const element = elementOf(schema);
  if (element === undefined || !isJsonArray(value)) return undefined;
  const kept = stored !== undefined && isJsonArray(stored) ? stored : [];
  for (const [index, item] of value.entries()) {
    if (kept.some((candidate) => sameJson(candidate, item))) continue;
    const found = assignedMember({
      schema: element,
      links,
      value: item,
      at: `${at}/${index}`,
    });
    if (found !== undefined) return found;
  }
  return undefined;
}

// Puts back every stored protected member an edit left out, or names one whose
// container the edit removed.
export function restoreMembers(
  input: Scope & Readonly<{ stored: JsonValue; candidate: JsonValue }>,
): Result<JsonValue, Fault> {
  const { links, stored, candidate } = input;
  const record = recordOf(input);
  if (record === undefined || !isJsonObject(stored)) return ok(candidate);
  let restored = candidate;
  for (const { name, type, access } of record.properties) {
    const kept = memberOf(stored, name);
    if (kept === undefined) continue;
    if (access === "readonly") {
      if (!isJsonObject(restored)) return refuse(`/${name}`);
      if (!Object.hasOwn(restored, name))
        restored = withMember(restored, name, kept);
      continue;
    }
    const replaced = memberOf(restored, name);
    const nested = restoreMembers({
      schema: type,
      links,
      stored: kept,
      candidate: replaced ?? null,
    });
    if (!nested.ok) return nested;
    if (replaced !== undefined && isJsonObject(restored))
      restored = withMember(restored, name, nested.value);
  }
  return ok(restored);
}

// Refuses a patch that writes at or inside a protected member, or that gives
// one a value through a container it replaces.
export function checkPatch(
  input: Scope & Readonly<{ stored: JsonValue; patch: JsonPatch }>,
): Result<JsonPatch, Fault> {
  const { links, stored, patch } = input;
  for (const operation of patch) {
    if (operation.op === "test") continue;
    const written = [
      operation.path,
      ...(operation.op === "move" ? [operation.from] : []),
    ];
    for (const pointer of written)
      if (isProtected(input, decodePointer(pointer))) return refuse(pointer);
    const path = decodePointer(operation.path);
    const schema = schemaAt(input, path);
    const value =
      "value" in operation ? operation.value
      : "from" in operation ? valueAt(stored, decodePointer(operation.from))
      : undefined;
    if (schema === undefined || value === undefined) continue;
    const found = assignedMember({
      schema,
      links,
      value,
      at: operation.path,
    });
    if (found !== undefined) return refuse(found);
  }
  return ok(patch);
}

function isProtected(scope: Scope, path: ReadonlyArray<string>): boolean {
  const [key, ...rest] = path;
  if (key === undefined) return false;
  const element = elementOf(scope.schema);
  if (element !== undefined)
    return isProtected({ ...scope, schema: element }, rest);
  const property = recordOf(scope)?.properties.find(({ name }) => name === key);
  return (
    property !== undefined &&
    (property.access !== undefined ||
      isProtected({ ...scope, schema: property.type }, rest))
  );
}

function schemaAt(
  scope: Scope,
  path: ReadonlyArray<string>,
): BeadSchema | undefined {
  const [key, ...rest] = path;
  if (key === undefined) return scope.schema;
  const next =
    elementOf(scope.schema) ??
    recordOf(scope)?.properties.find(({ name }) => name === key)?.type;
  return next === undefined ? undefined : (
      schemaAt({ ...scope, schema: next }, rest)
    );
}
