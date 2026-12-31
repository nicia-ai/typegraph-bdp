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
import { memberSchema, resolved, type Schemas } from "./packages/schemas.ts";
import {
  elementSchema,
  fieldsOf,
  type Shape,
  writtenAs,
} from "./packages/value.ts";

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
  const extras = records.flatMap(
    ({ additionalProperties }) => additionalProperties ?? [],
  );
  return {
    kind: "record",
    ...(extras.length === 0 ? {} : { additionalProperties: either(extras) }),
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

// What a value declares of the item at one index, where it is a collection.
function elementAt(
  scope: Scope,
  value: JsonValue | undefined,
  index: number,
): BeadSchema | undefined {
  const elements = possible(scope, value).flatMap(
    (shape) => elementSchema(shape, index) ?? [],
  );
  return elements.length === 0 ? undefined : either(elements);
}

// Whether each index of a value has a meaning of its own, so that no item can
// stand in for another.
const isPositional = (scope: Scope, value: JsonValue): boolean =>
  possible(scope, value).some(({ kind }) => kind === "tuple");

const propertyOf = (
  record: RecordSchema | undefined,
  name: string,
): PropertySchema | undefined =>
  record?.properties.find((property) => property.name === name);

// Each member a value holds, as its record declares it.
function heldMembers(
  record: RecordSchema,
  value: JsonValue,
): ReadonlyArray<Pick<PropertySchema, "name" | "type" | "access">> {
  const { additionalProperties } = record;
  if (!isJsonObject(value)) return [];
  const named = new Set(record.properties.map(({ name }) => name));
  return [
    ...record.properties.filter(({ name }) => Object.hasOwn(value, name)),
    ...(additionalProperties === undefined ?
      []
    : Object.keys(value)
        .filter((name) => !named.has(name))
        .map((name) => ({ name, type: additionalProperties }))),
  ];
}

// The stored items that can vouch for the item at an index: any of them, or the
// one at that index where each has a meaning of its own.
function vouchersOf(
  scope: Scope,
  value: JsonValue,
  stored: JsonValue | undefined,
): (index: number) => ReadonlyArray<JsonValue> {
  if (stored === undefined || !isJsonArray(stored)) return () => [];
  return isPositional(scope, value) ?
      (index) => stored.slice(index, index + 1)
    : () => stored;
}

// Where a value assigns a protected member. An element of a collection that
// matches a stored one carries it along unchanged and assigns nothing.
export function assignedMember(
  input: Scope &
    Readonly<{ value: JsonValue; stored?: JsonValue | undefined; at?: string }>,
): string | undefined {
  const { schemas, value, stored, at = "" } = input;
  const record = recordOf(input, value);
  if (record !== undefined && isJsonObject(value)) {
    for (const { name, type, access } of heldMembers(record, value)) {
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
  if (!isJsonArray(value)) return undefined;
  const kept = vouchersOf(input, value, stored);
  for (const [index, item] of value.entries()) {
    const element = elementAt(input, value, index);
    if (
      element === undefined ||
      kept(index).some((candidate) => sameJson(candidate, item))
    )
      continue;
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
  if (isJsonArray(stored) && isPositional(input, stored))
    return restoreItems(input, stored);
  const record = recordOf(input, stored);
  if (record === undefined || !isJsonObject(stored)) return ok(candidate);
  let restored = candidate;
  for (const { name, type, access } of heldMembers(record, stored)) {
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

// Puts back what an edit left out of each position of a tuple.
function restoreItems(
  { schema, schemas, candidate }: Scope & Readonly<{ candidate: JsonValue }>,
  stored: ReadonlyArray<JsonValue>,
): Result<JsonValue, Fault> {
  const items = isJsonArray(candidate) ? candidate : [];
  const restored: JsonValue[] = [];
  for (const [index, kept] of stored.entries()) {
    const element = elementAt({ schema, schemas }, [...stored], index);
    const nested =
      element === undefined ?
        ok(items[index] ?? null)
      : restoreMembers({
          schema: element,
          schemas,
          stored: kept,
          candidate: items[index] ?? null,
        });
    if (!nested.ok) return nested;
    restored.push(nested.value);
  }
  // A list of another length is no tuple, which the check that follows says.
  return ok(items.length === stored.length ? restored : candidate);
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
    for (const { name, type, access } of heldMembers(record, value)) {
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
  if (!isJsonArray(value)) return undefined;
  const kept = vouchersOf(input, value, stored);
  for (const [index, item] of value.entries()) {
    const element = elementAt(input, value, index);
    if (element === undefined) continue;
    const problems = [undefined, ...kept(index)].map((candidate) =>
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

// What a value declares of one member or item.
function declaredOf(
  scope: Scope,
  value: JsonValue | undefined,
  key: string,
): BeadSchema | undefined {
  const record = recordOf(scope, value);
  return (
    (record === undefined ? undefined : memberSchema(record, key)) ??
    elementAt(scope, value, Number(key))
  );
}

function isProtected(
  scope: Scope,
  value: JsonValue | undefined,
  path: ReadonlyArray<string>,
): boolean {
  const [key, ...rest] = path;
  if (key === undefined) return false;
  const inner = value === undefined ? undefined : childOf(value, key);
  const schema = declaredOf(scope, value, key);
  return (
    propertyOf(recordOf(scope, value), key)?.access !== undefined ||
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
  const schema = declaredOf(scope, value, key);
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
    for (const [index, item] of stored.entries()) {
      const found = transitionProblem({
        from: elementAt({ schema: from, schemas }, stored, index) ?? OPEN,
        to: elementAt({ schema: to, schemas }, stored, index) ?? OPEN,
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
      from: before?.type ?? source?.additionalProperties ?? OPEN,
      to: after?.type ?? destination?.additionalProperties ?? OPEN,
      schemas,
      stored: value,
      at: pointer,
    });
    if (nested !== undefined) return nested;
  }
  return undefined;
}
