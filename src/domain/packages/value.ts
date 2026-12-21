import { z } from "zod";

import {
  type JsonValue,
  type Metadata,
  resourceRefSchema,
} from "../../contracts.ts";
import type {
  BeadSchema,
  RecordSchema,
  ScalarSchema,
  TypeRef,
} from "../../contracts/model.ts";
import { AppError } from "../../errors.ts";
import { parseJson } from "../../parsing.ts";
import { assertNever, requireDefined } from "../../result.ts";
import { isJsonArray, isJsonObject } from "../json.ts";
import { canonicalJson } from "../json.ts";

// Checks a value against a Model schema. Nothing is coerced or filled in.
// Answers with the first problem, named by where in the value it stands.

export type RelationshipSchemas = (relationship: TypeRef) => RecordSchema;

type Check = Readonly<{
  schema: BeadSchema;
  value: JsonValue;
  at: string;
  relationships: RelationshipSchemas;
  from: "caller" | "service";
}>;

// A value the service produced may carry computed properties, which no caller
// can supply.
export function valueProblem(
  input: Readonly<{
    schema: BeadSchema;
    value: JsonValue;
    relationships: RelationshipSchemas;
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
  const { schema, value, at, relationships } = input;
  switch (schema.kind) {
    case "any":
      return undefined;
    case "scalar":
      return checkScalar(schema, value, at);
    case "literal":
      return canonicalJson(schema.value) === canonicalJson(value) ?
          undefined
        : problem(at, JSON.stringify(schema.value));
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
        schema: arm.payload ?? { kind: "record", properties: [], open: false },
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
    case "ref":
      return checkReference(value, at);
    case "link":
      return schema.compact ?
          checkReference(value, at)
        : checkRecord({
            ...input,
            schema: relationships(schema.relationship),
          });
    case "json-type":
      return checkOpaque(schema, value, at);
    default:
      return assertNever(schema);
  }
}

function checkReference(value: JsonValue, at: string): string | undefined {
  return resourceRefSchema.safeParse(value).success ?
      undefined
    : problem(at, "a resource reference");
}

function checkRecord(
  input: Omit<Check, "schema"> & Readonly<{ schema: RecordSchema }>,
): string | undefined {
  const { schema, value, at, from } = input;
  if (!isJsonObject(value)) return problem(at, "an object");
  const declared = new Set(schema.properties.map(({ name }) => name));
  const unknown =
    schema.open ? undefined : (
      Object.keys(value).find((name) => !declared.has(name))
    );
  if (unknown !== undefined) return `${at}/${unknown} is not declared`;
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

function checkSet(
  input: Omit<Check, "schema"> &
    Readonly<{ schema: Extract<BeadSchema, { kind: "set" }> }>,
): string | undefined {
  const { schema, value, at } = input;
  if (!isJsonArray(value)) return problem(at, "an array");
  const { on } = schema;
  const keys = value.map((item) =>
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

const compiled = new Map<string, z.ZodType>();

// Compiles an inline JSON Schema. A `url` source would have to be fetched, so
// installation refuses it.
function compileJsonSchema(text: string): z.ZodType {
  const known = compiled.get(text);
  if (known !== undefined) return known;
  const parsed = parseJson(text);
  if (!parsed.ok)
    throw new AppError("validation", "An inline JSON Schema is not JSON");
  try {
    const schema = z.fromJSONSchema(schemaDocument(parsed.value));
    compiled.set(text, schema);
    return schema;
  } catch (cause) {
    throw new AppError(
      "validation",
      "An inline JSON Schema cannot be evaluated",
      { cause },
    );
  }
}

const SUBSCHEMA = ["items", "additionalProperties", "not", "contains"] as const;
const SUBSCHEMA_LISTS = ["anyOf", "oneOf", "allOf", "prefixItems"] as const;
const SUBSCHEMA_MAPS = ["properties", "patternProperties", "$defs"] as const;

// Drops `format` from every schema position, since the evaluator asserts it.
function unformatted(schema: Metadata): Metadata {
  const { format: _format, ...rest } = schema;
  const nested = (value: JsonValue): JsonValue =>
    isJsonObject(value) ? unformatted(value) : value;
  const result: Record<string, JsonValue> = { ...rest };
  for (const key of SUBSCHEMA) {
    const value = rest[key];
    if (value !== undefined) result[key] = nested(value);
  }
  for (const key of SUBSCHEMA_LISTS) {
    const value = rest[key];
    if (value !== undefined && isJsonArray(value))
      result[key] = value.map(nested);
  }
  for (const key of SUBSCHEMA_MAPS) {
    const value = rest[key];
    if (value !== undefined && isJsonObject(value))
      result[key] = Object.fromEntries(
        Object.entries(value).map(([name, item]) => [name, nested(item)]),
      );
  }
  return result;
}

const jsonSchemaDocument = z.custom<Parameters<typeof z.fromJSONSchema>[0]>(
  (value) =>
    typeof value === "boolean" || (value !== null && typeof value === "object"),
);
const metadataDocument = z.record(z.string(), z.json());

function schemaDocument(
  value: unknown,
): Parameters<typeof z.fromJSONSchema>[0] {
  return typeof value === "boolean" ? value : (
      jsonSchemaDocument.parse(unformatted(metadataDocument.parse(value)))
    );
}

function checkOpaque(
  schema: Extract<BeadSchema, { kind: "json-type" }>,
  value: JsonValue,
  at: string,
): string | undefined {
  if (schema.jsonSchema.kind === "url")
    throw new AppError("internal", "A JSON Schema by URL was installed");
  const parsed = compileJsonSchema(schema.jsonSchema.text).safeParse(value);
  if (parsed.success) return undefined;
  const issue = requireDefined(parsed.error.issues[0], "A failed parse");
  return `${[at, ...issue.path.map(String)].join("/")}: ${issue.message}`;
}
