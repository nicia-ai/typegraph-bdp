import { z } from "zod";

import {
  type JsonValue,
  RESOURCE_FIELDS,
  resourceRefSchema,
} from "../../contracts.ts";
import type {
  BeadSchema,
  RecordSchema,
  ScalarSchema,
} from "../../contracts/model.ts";
import { assertNever } from "../../result.ts";
import { compareCodeUnits } from "../compare.ts";
import {
  canonicalJson,
  childOf,
  isJsonArray,
  isJsonObject,
  memberOf,
  sameJson,
} from "../json.ts";
import { memberSchema, resolved, type Schemas } from "./schemas.ts";

// What a value is under a Model schema: whether it satisfies it, which
// alternative it was written as, and what it equals.

// Answers with the first problem, named by where in the value it stands. Nothing
// is coerced or filled in.

type Check = Readonly<{
  schema: BeadSchema;
  value: JsonValue;
  at: string;
  schemas: Schemas;
  from: "caller" | "service";
}>;

// A value the service produced may carry computed properties, which no caller
// can supply.
export function valueProblem(
  input: Readonly<{
    schema: BeadSchema;
    value: JsonValue;
    schemas: Schemas;
    at?: string;
    from?: Check["from"];
  }>,
): string | undefined {
  return check({ from: "caller", at: "", ...input });
}

const problem = (at: string, expected: string): string =>
  `${at === "" ? "The value" : at} must be ${expected}`;

function first<T>(
  items: ReadonlyArray<T>,
  find: (item: T, index: number) => string | undefined,
): string | undefined {
  for (const [index, item] of items.entries()) {
    const found = find(item, index);
    if (found !== undefined) return found;
  }
  return undefined;
}

function check(input: Check): string | undefined {
  const { value, at, schemas } = input;
  const schema = resolved(schemas, input.schema);
  switch (schema.kind) {
    case "any":
      return undefined;
    case "never":
      return problem(at, "absent");
    case "scalar":
      return checkScalar(schema, value, at);
    case "literal":
      return sameJson(schema.value, value) ? undefined : (
          problem(at, JSON.stringify(schema.value))
        );
    case "record":
      return checkRecord({ ...input, schema });
    case "d-u": {
      if (!isJsonObject(value)) return problem(at, "an object");
      const { kind, ...fields } = value;
      const arm = schema.arms.find(({ tag }) => tag === kind);
      if (arm === undefined)
        return problem(
          `${at}/kind`,
          `one of ${schema.arms.map(({ tag }) => tag).join(", ")}`,
        );
      return check({
        ...input,
        schema: arm.payload ?? { kind: "record", properties: [] },
        value: fields,
      });
    }
    case "union": {
      const problems = schema.options.map((option) =>
        check({ ...input, schema: option }),
      );
      return problems.includes(undefined) ? undefined : (
          ((problems.length === 1 ? problems[0] : undefined) ??
            problem(at, "one of the declared alternatives"))
        );
    }
    case "array":
    case "sequence":
    case "stream":
      return checkItems({ ...input, schema });
    case "set":
      return checkSet({ ...input, schema });
    case "tuple":
      return checkTuple({ ...input, schema });
    case "ref":
      return checkReference(value, at);
    case "link":
      return schema.compact ?
          checkReference(value, at)
        : checkRecord({
            ...input,
            schema: schemas.link(schema.relationship),
          });
    case "rep":
      return checkRepresentation({ ...input, schema });
    default:
      return assertNever(schema);
  }
}

function checkReference(value: JsonValue, at: string): string | undefined {
  return resourceRefSchema.safeParse(value).success ?
      undefined
    : problem(at, "a resource reference");
}

// A representation may have been projected, so what is missing is no fault. The
// body it does show is checked under its own type, which can refine the one
// asked for.
function checkRepresentation(
  input: Omit<Check, "schema"> &
    Readonly<{ schema: Extract<BeadSchema, { kind: "rep" }> }>,
): string | undefined {
  const { value, at, schemas } = input;
  if (!isJsonObject(value)) return problem(at, "a resource representation");
  const { type, authority, body, retired } = value;
  const stray = Object.keys(value).find((name) => !RESOURCE_FIELDS.has(name));
  if (
    stray !== undefined ||
    typeof type !== "string" ||
    checkReference(value["id"] ?? null, at) !== undefined
  )
    return problem(at, "a resource representation");
  const wanted = input.schema.body;
  if (wanted.kind !== "type-ref" || retired === true) return undefined;
  const schema = schemas.body(
    { type, ...(typeof authority === "string" ? { authority } : {}) },
    wanted.id,
  );
  if (schema === undefined)
    return problem(at, `a representation of ${wanted.id.memberName}`);
  if (body === undefined) return undefined;
  if (!isJsonObject(body)) return problem(`${at}/body`, "an object");
  return first(Object.entries(body), ([name, member]) => {
    const declared = memberSchema(schema, name);
    return declared === undefined ?
        `${at}/body/${name} is not declared`
      : check({
          ...input,
          schema: declared,
          value: member,
          at: `${at}/body/${name}`,
        });
  });
}

function checkRecord(
  input: Omit<Check, "schema"> & Readonly<{ schema: RecordSchema }>,
): string | undefined {
  const { schema, value, at, from } = input;
  if (!isJsonObject(value)) return problem(at, "an object");
  const declared = new Set(schema.properties.map(({ name }) => name));
  const { additionalProperties: extra } = schema;
  const stray = first(Object.entries(value), ([name, member]) => {
    if (declared.has(name)) return undefined;
    const path = `${at}/${name}`;
    return extra === undefined ?
        `${path} is not declared`
      : check({ ...input, schema: extra, value: member, at: path });
  });
  if (stray !== undefined) return stray;
  return first(schema.properties, (property) => {
    const { name, type, required, access } = property;
    const present = Object.hasOwn(value, name) ? value[name] : undefined;
    const path = `${at}/${name}`;
    if (access === "computed" && present !== undefined && from === "caller")
      return `${path} is computed and cannot be supplied`;
    if (present === undefined)
      return required && access !== "computed" ?
          `${path} is required`
        : undefined;
    return check({ ...input, schema: type, value: present, at: path });
  });
}

function checkItems(
  input: Omit<Check, "schema"> &
    Readonly<{
      schema: Extract<BeadSchema, { kind: "array" | "sequence" | "stream" }>;
    }>,
): string | undefined {
  const { schema, value, at } = input;
  if (!isJsonArray(value)) return problem(at, "an array");
  const { minItems, maxItems, uniqueItems } =
    schema.kind === "array" ? (schema.constraints ?? {}) : {};
  if (minItems !== undefined && value.length < minItems)
    return problem(at, `at least ${minItems} items`);
  if (maxItems !== undefined && value.length > maxItems)
    return problem(at, `at most ${maxItems} items`);
  if (uniqueItems === true && !areDistinct(value.map(canonicalJson)))
    return problem(at, "distinct items");
  return first(value, (item, index) =>
    check({
      ...input,
      schema: schema.element,
      value: item,
      at: `${at}/${index}`,
    }),
  );
}

function checkTuple(
  input: Omit<Check, "schema"> &
    Readonly<{ schema: Extract<BeadSchema, { kind: "tuple" }> }>,
): string | undefined {
  const { schema, value, at } = input;
  const { elements } = schema;
  if (!isJsonArray(value) || value.length !== elements.length)
    return problem(at, `an array of exactly ${elements.length} items`);
  return first(elements, (element, index) =>
    check({
      ...input,
      schema: element,
      value: value[index] ?? null,
      at: `${at}/${index}`,
    }),
  );
}

function checkSet(
  input: Omit<Check, "schema"> &
    Readonly<{ schema: Extract<BeadSchema, { kind: "set" }> }>,
): string | undefined {
  const { schema, value, at, schemas } = input;
  if (!isJsonArray(value)) return problem(at, "an array");
  const { on } = schema;
  const keys = value
    .map((item) => comparable(schemas, schema.element, item))
    .map((item) =>
      on === undefined || !isJsonObject(item) ?
        canonicalJson(item)
      : canonicalJson(on.map((name) => item[name] ?? null)),
    );
  return areDistinct(keys) ?
      first(value, (item, index) =>
        check({
          ...input,
          schema: schema.element,
          value: item,
          at: `${at}/${index}`,
        }),
      )
    : problem(
        at,
        on === undefined ?
          "a set of distinct elements"
        : `a set distinct by ${on.join(", ")}`,
      );
}

const areDistinct = (keys: ReadonlyArray<string>): boolean =>
  new Set(keys).size === keys.length;

function isScalarOf(of: ScalarSchema["of"], value: JsonValue): boolean {
  switch (of) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number";
    case "integer":
      return Number.isInteger(value);
    case "bool":
      return typeof value === "boolean";
    case "bytes":
      return typeof value === "string" && z.base64().safeParse(value).success;
    default:
      return assertNever(of);
  }
}

const SCALAR_NAMES: Readonly<Record<ScalarSchema["of"], string>> = {
  string: "a string",
  number: "a number",
  integer: "an integer",
  bool: "a boolean",
  bytes: "a base64 string",
};

// JSON Schema 2020-12 assertions. Lengths count code points and a pattern is
// unanchored. `format` is an annotation and asserts nothing.
function checkScalar(
  schema: ScalarSchema,
  value: JsonValue,
  at: string,
): string | undefined {
  if (!isScalarOf(schema.of, value))
    return problem(at, SCALAR_NAMES[schema.of]);
  const { constraints: bounds } = schema;
  if (bounds === undefined) return undefined;
  if (typeof value === "number") {
    if (bounds.minimum !== undefined && value < bounds.minimum)
      return problem(at, `at least ${bounds.minimum}`);
    if (bounds.maximum !== undefined && value > bounds.maximum)
      return problem(at, `at most ${bounds.maximum}`);
    if (
      bounds.exclusiveMinimum !== undefined &&
      value <= bounds.exclusiveMinimum
    )
      return problem(at, `more than ${bounds.exclusiveMinimum}`);
    if (
      bounds.exclusiveMaximum !== undefined &&
      value >= bounds.exclusiveMaximum
    )
      return problem(at, `less than ${bounds.exclusiveMaximum}`);
    if (
      bounds.multipleOf !== undefined &&
      !isMultiple(value, bounds.multipleOf)
    )
      return problem(at, `a multiple of ${bounds.multipleOf}`);
    return undefined;
  }
  if (typeof value !== "string") return undefined;
  const length = Array.from(value).length;
  if (bounds.minLength !== undefined && length < bounds.minLength)
    return problem(at, `at least ${bounds.minLength} characters`);
  if (bounds.maxLength !== undefined && length > bounds.maxLength)
    return problem(at, `at most ${bounds.maxLength} characters`);
  if (
    bounds.pattern !== undefined &&
    !new RegExp(bounds.pattern, "u").test(value)
  )
    return problem(at, `a string matching ${bounds.pattern}`);
  return undefined;
}

const QUOTIENT_TOLERANCE = 1e-9;
function isMultiple(value: number, unit: number): boolean {
  const quotient = value / unit;
  return (
    Math.abs(quotient - Math.round(quotient)) <=
    QUOTIENT_TOLERANCE * Math.max(1, Math.abs(quotient))
  );
}

// A schema that says what a value holds, with every name and choice settled.
export type Shape = Exclude<
  BeadSchema,
  Readonly<{ kind: "type-ref" | "union" | "d-u" }>
>;

// What a value was written as. Alternatives of a union can overlap, so one
// value may have been written as several, and none admits an invalid one.
export function writtenAs(
  schemas: Schemas,
  schema: BeadSchema,
  value: JsonValue,
): ReadonlyArray<Shape> {
  const shape = resolved(schemas, schema);
  if (shape.kind === "union")
    return shape.options
      .filter(
        (option) =>
          valueProblem({ schema: option, value, schemas }) === undefined,
      )
      .flatMap((option) => writtenAs(schemas, option, value));
  if (shape.kind !== "d-u") return [shape];
  const payload = shape.arms.find(
    ({ tag }) => tag === memberOf(value, "kind"),
  )?.payload;
  return payload === undefined ? [] : writtenAs(schemas, payload, value);
}

// A valid value spelled so that two are equal under their schema exactly when
// their spellings are. Only the order of a declared set says nothing.
export function comparable(
  schemas: Schemas,
  schema: BeadSchema,
  value: JsonValue,
): JsonValue {
  const spellings = new Map(
    writtenAs(schemas, schema, value).map((shape) => {
      const spelled = comparableAs(schemas, shape, value);
      return [canonicalJson(spelled), spelled] as const;
    }),
  );
  // Where alternatives disagree about equality, only equal JSON is equal.
  const [only, second] = spellings.values();
  return only === undefined || second !== undefined ? value : only;
}

function comparableAs(
  schemas: Schemas,
  shape: Shape,
  value: JsonValue,
): JsonValue {
  switch (shape.kind) {
    case "record":
      return comparableRecord(schemas, shape, value);
    case "link":
      return shape.compact ? value : (
          comparableRecord(schemas, schemas.link(shape.relationship), value)
        );
    case "array":
    case "set": {
      if (!isJsonArray(value)) return value;
      const items = value.map((item) =>
        comparable(schemas, shape.element, item),
      );
      return shape.kind === "array" ?
          items
        : items.toSorted((left, right) =>
            compareCodeUnits(canonicalJson(left), canonicalJson(right)),
          );
    }
    case "tuple":
      return isJsonArray(value) ?
          value.map((item, index) => {
            const element = shape.elements[index];
            return element === undefined ? item : (
                comparable(schemas, element, item)
              );
          })
        : value;
    case "ref":
    case "any":
    case "never":
    case "literal":
    case "scalar":
    case "rep":
    case "sequence":
    case "stream":
      return value;
    default:
      return assertNever(shape);
  }
}

const comparableRecord = (
  schemas: Schemas,
  record: RecordSchema,
  value: JsonValue,
): JsonValue =>
  isJsonObject(value) ?
    Object.fromEntries(
      Object.entries(value).map(([name, member]) => {
        const declared = memberSchema(record, name);
        return [
          name,
          declared === undefined ? member : (
            comparable(schemas, declared, member)
          ),
        ];
      }),
    )
  : value;

// What a schema declares of the part of a valid value that a path leads to, or
// nothing where the value is open there.
export function declaredAt(
  schemas: Schemas,
  schema: BeadSchema,
  value: JsonValue,
  path: ReadonlyArray<string>,
): BeadSchema | undefined {
  const [key, ...rest] = path;
  if (key === undefined) return schema;
  const inner = childOf(value, key);
  if (inner === undefined) return undefined;
  const options = writtenAs(schemas, schema, value).flatMap((shape) => {
    const record = fieldsOf(schemas, shape);
    const next =
      record === undefined ?
        elementSchema(shape, Number(key))
      : memberSchema(record, key);
    const found =
      next === undefined ? undefined : declaredAt(schemas, next, inner, rest);
    return found === undefined ? [] : [found];
  });
  const [only, second] = options;
  return second === undefined ? only : { kind: "union", options };
}

// What a shape declares of one item, where it is a collection.
export const elementSchema = (
  shape: BeadSchema,
  index: number,
): BeadSchema | undefined =>
  shape.kind === "tuple" ? shape.elements[index]
  : "element" in shape ? shape.element
  : undefined;

// The record a shape is, where it is one.
export const fieldsOf = (
  schemas: Schemas,
  shape: Shape,
): RecordSchema | undefined =>
  shape.kind === "record" ? shape
  : shape.kind === "link" && !shape.compact ? schemas.link(shape.relationship)
  : undefined;
