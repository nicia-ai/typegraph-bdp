import type { Fault, JsonPatch, JsonValue } from "../contracts.ts";
import type {
  BeadSchema,
  PropertySchema,
  RecordSchema,
} from "../contracts/model.ts";
import { err, ok, type Result } from "../result.ts";
import {
  childOf,
  decodePointer,
  isJsonArray,
  isJsonObject,
  memberOf,
  sameJson,
  valueAt,
  withMember,
} from "./json.ts";
import { resolved, type Schemas } from "./packages/schemas.ts";
import { fieldsOf, type Shape, writtenAs } from "./packages/value.ts";

// Members only the service writes. A caller can neither assign nor remove one,
// and an edit that leaves one out keeps the stored value.

const OPEN: BeadSchema = { kind: "any" };

type Scope = Readonly<{ schema: BeadSchema; schemas: Schemas }>;

const refuse = (at: string): Result<never, Fault> =>
  err({
    code: "validation-failed",
    detail: `${at} is written only by the service`,
  });

// Every shape a schema offers, whatever was written.
function shapesOf(schemas: Schemas, schema: BeadSchema): ReadonlyArray<Shape> {
  const shape = resolved(schemas, schema);
  if (shape.kind === "union")
    return shape.options.flatMap((option) => shapesOf(schemas, option));
  return shape.kind === "d-u" ?
      shape.arms.flatMap(({ payload }) =>
        payload === undefined ? [] : shapesOf(schemas, payload),
      )
    : [shape];
}

// What a value may have been written as. One nothing admits is held to every
// shape, so no rule is escaped by breaking another.
function possible(
  { schema, schemas }: Scope,
  value: JsonValue | undefined,
): ReadonlyArray<Shape> {
  const written = value === undefined ? [] : writtenAs(schemas, schema, value);
  return written.length === 0 ? shapesOf(schemas, schema) : written;
}

const either = (options: ReadonlyArray<BeadSchema>): BeadSchema => {
  const [only, second] = options;
  return only !== undefined && second === undefined ?
      only
    : { kind: "union", options };
};

// The record a value is, where any shape it may have protects a member.
function recordOf(
  scope: Scope,
  value: JsonValue | undefined,
): RecordSchema | undefined {
  const records = possible(scope, value).flatMap(
    (shape) => fieldsOf(scope.schemas, shape) ?? [],
  );
  const [first, second] = records;
  if (first === undefined || second === undefined) return first;
  const properties = Map.groupBy(
    records.flatMap((record) => record.properties),
    ({ name }) => name,
  );
  return {
    kind: "record",
    open: records.some(({ open }) => open),
    properties: [...properties].map(([name, declared]) => {
      const guarded = declared.find(({ access }) => access !== undefined);
      return {
        name,
        required: false,
        type: either(declared.map(({ type }) => type)),
        ...(guarded?.access === undefined ? {} : { access: guarded.access }),
      };
    }),
  };
}

function elementOf(
  scope: Scope,
  value: JsonValue | undefined,
): BeadSchema | undefined {
  const elements = possible(scope, value).flatMap((shape) =>
    shape.kind === "array" || shape.kind === "set" ? [shape.element] : [],
  );
  return elements.length === 0 ? undefined : either(elements);
}

const propertyOf = (
  record: RecordSchema | undefined,
  name: string,
): PropertySchema | undefined =>
  record?.properties.find((property) => property.name === name);

// Where a value assigns a protected member. An element of a collection that
// matches a stored one carries it along unchanged and assigns nothing.
export function assignedMember(
  input: Scope &
    Readonly<{ value: JsonValue; stored?: JsonValue | undefined; at?: string }>,
): string | undefined {
  const { schemas, value, stored, at = "" } = input;
  const record = recordOf(input, value);
  if (record !== undefined && isJsonObject(value)) {
    for (const { name, type, access } of record.properties) {
      const member = memberOf(value, name);
      if (member === undefined) continue;
      if (access !== undefined) return `${at}/${name}`;
      const found = assignedMember({
        schema: type,
        schemas,
        value: member,
        stored: memberOf(stored, name),
        at: `${at}/${name}`,
      });
      if (found !== undefined) return found;
    }
    return undefined;
  }
  const element = elementOf(input, value);
  if (element === undefined || !isJsonArray(value)) return undefined;
  const kept = stored !== undefined && isJsonArray(stored) ? stored : [];
  for (const [index, item] of value.entries()) {
    if (kept.some((candidate) => sameJson(candidate, item))) continue;
    const found = assignedMember({
      schema: element,
      schemas,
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
  const { schemas, stored, candidate } = input;
  const record = recordOf(input, stored);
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
      schemas,
      stored: kept,
      candidate: replaced ?? null,
    });
    if (!nested.ok) return nested;
    if (replaced !== undefined && isJsonObject(restored))
      restored = withMember(restored, name, nested.value);
  }
  // Another alternative would hand what the service wrote to the caller.
  const left = recordOf(input, restored);
  const exposed = record.properties.find(
    ({ name, access }) =>
      access === "readonly" &&
      memberOf(stored, name) !== undefined &&
      propertyOf(left, name)?.access !== "readonly",
  );
  return exposed === undefined ? ok(restored) : refuse(`/${exposed.name}`);
}

// Where a finished edit holds something in the service's name that the service
// did not write: a patch can turn a value into an alternative that protects
// what the caller put there. An element may have moved, so any stored one can
// vouch for it.
export function forgedMember(
  input: Scope &
    Readonly<{ value: JsonValue; stored: JsonValue | undefined; at?: string }>,
): string | undefined {
  const { schemas, value, stored, at = "" } = input;
  const record = recordOf(input, value);
  if (record !== undefined && isJsonObject(value)) {
    const before = recordOf(input, stored);
    for (const { name, type, access } of record.properties) {
      const member = memberOf(value, name);
      if (member === undefined) continue;
      const kept = memberOf(stored, name);
      const vouched =
        kept !== undefined &&
        propertyOf(before, name)?.access === "readonly" &&
        sameJson(kept, member);
      if (access === "readonly" && !vouched) return `${at}/${name}`;
      const found =
        access === undefined ?
          forgedMember({
            schema: type,
            schemas,
            value: member,
            stored: kept,
            at: `${at}/${name}`,
          })
        : undefined;
      if (found !== undefined) return found;
    }
    return undefined;
  }
  const element = elementOf(input, value);
  if (element === undefined || !isJsonArray(value)) return undefined;
  const held = [
    undefined,
    ...(stored !== undefined && isJsonArray(stored) ? stored : []),
  ];
  for (const [index, item] of value.entries()) {
    const problems = held.map((candidate) =>
      forgedMember({
        schema: element,
        schemas,
        value: item,
        stored: candidate,
        at: `${at}/${index}`,
      }),
    );
    if (!problems.includes(undefined)) return problems[0];
  }
  return undefined;
}

// Refuses a patch that writes at or inside a protected member, or that gives
// one a value through a container it replaces.
export function checkPatch(
  input: Scope & Readonly<{ stored: JsonValue; patch: JsonPatch }>,
): Result<JsonPatch, Fault> {
  const { schemas, stored, patch } = input;
  for (const operation of patch) {
    if (operation.op === "test") continue;
    const written = [
      operation.path,
      ...(operation.op === "move" ? [operation.from] : []),
    ];
    for (const pointer of written)
      if (isProtected(input, stored, decodePointer(pointer)))
        return refuse(pointer);
    const path = decodePointer(operation.path);
    const schema = schemaAt(input, stored, path);
    const value =
      "value" in operation ? operation.value
      : "from" in operation ? valueAt(stored, decodePointer(operation.from))
      : undefined;
    if (schema === undefined || value === undefined) continue;
    const found = assignedMember({
      schema,
      schemas,
      value,
      at: operation.path,
    });
    if (found !== undefined) return refuse(found);
  }
  return ok(patch);
}

function isProtected(
  scope: Scope,
  value: JsonValue | undefined,
  path: ReadonlyArray<string>,
): boolean {
  const [key, ...rest] = path;
  if (key === undefined) return false;
  const inner = value === undefined ? undefined : childOf(value, key);
  const property = propertyOf(recordOf(scope, value), key);
  const schema = property?.type ?? elementOf(scope, value);
  return (
    property?.access !== undefined ||
    (schema !== undefined && isProtected({ ...scope, schema }, inner, rest))
  );
}

function schemaAt(
  scope: Scope,
  value: JsonValue | undefined,
  path: ReadonlyArray<string>,
): BeadSchema | undefined {
  const [key, ...rest] = path;
  if (key === undefined) return scope.schema;
  const inner = value === undefined ? undefined : childOf(value, key);
  const schema =
    propertyOf(recordOf(scope, value), key)?.type ?? elementOf(scope, value);
  return schema === undefined ? undefined : (
      schemaAt({ ...scope, schema }, inner, rest)
    );
}

// Why a stored value cannot change its type as it stands. What the service
// vouched for must not become a caller's to write, nor a caller's value turn
// into something the service vouches for.
export function transitionProblem(
  input: Readonly<{
    from: BeadSchema;
    to: BeadSchema;
    schemas: Schemas;
    stored: JsonValue;
    at?: string;
  }>,
): string | undefined {
  const { from, to, schemas, stored, at = "" } = input;
  if (isJsonArray(stored)) {
    const elements = {
      from: elementOf({ schema: from, schemas }, stored) ?? OPEN,
      to: elementOf({ schema: to, schemas }, stored) ?? OPEN,
    };
    for (const [index, item] of stored.entries()) {
      const found = transitionProblem({
        ...elements,
        schemas,
        stored: item,
        at: `${at}/${index}`,
      });
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if (!isJsonObject(stored)) return undefined;
  const source = recordOf({ schema: from, schemas }, stored);
  const destination = recordOf({ schema: to, schemas }, stored);
  for (const [name, value] of Object.entries(stored)) {
    const before = propertyOf(source, name);
    const after = propertyOf(destination, name);
    const pointer = `${at}/${name}`;
    if ((before?.access === "readonly") !== (after?.access === "readonly"))
      return before?.access === "readonly" ?
          `${pointer} is written only by the service, and the new type would drop or expose it`
        : `${pointer} would become the service's own under the new type`;
    const nested = transitionProblem({
      from: before?.type ?? OPEN,
      to: after?.type ?? OPEN,
      schemas,
      stored: value,
      at: pointer,
    });
    if (nested !== undefined) return nested;
  }
  return undefined;
}
