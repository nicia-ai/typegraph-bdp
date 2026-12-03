import { getEmbeddingDimensions } from "@nicia-ai/typegraph/core";
import { z } from "zod";

import {
  type JsonValue,
  jsonValueSchema,
  type Metadata,
  metadataSchema,
} from "../../contracts.ts";
import { ValidationError } from "../../errors.ts";

// The subset of BDP's BeadSchema a Zod schema lowers to. A type the arms cannot
// express structurally is carried as its JSON Schema text.
type BeadSchema =
  | Readonly<{ kind: "scalar"; of: "string" | "number" | "bool" }>
  | Readonly<{ kind: "literal"; value: JsonValue }>
  | Readonly<{
      kind: "nominal";
      name: string;
      base: BeadSchema;
      refinement?: Metadata;
    }>
  | Readonly<{
      kind: "record";
      fields: ReadonlyArray<
        Readonly<{ name: string; type: BeadSchema; required: boolean }>
      >;
      open: boolean;
    }>
  | Readonly<{ kind: "union"; options: ReadonlyArray<BeadSchema> }>
  | Readonly<{ kind: "array"; element: BeadSchema }>
  | Readonly<{ kind: "type-ref"; to: Readonly<{ path: string }> }>
  | Readonly<{ kind: "json-schema"; text: string }>;

type PropertyDeclaration = Readonly<{ name: string; type: BeadSchema }>;
export type TypeDef = Readonly<{
  properties: ReadonlyArray<PropertyDeclaration>;
}>;

type Schema = z.core.$ZodType;
type Shape = Readonly<Record<string, Schema>>;

// JSON Schema keywords that narrow a scalar or an array without changing its shape.
const REFINEMENT_KEYWORDS = [
  "format",
  "pattern",
  "minLength",
  "maxLength",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
  "minItems",
  "maxItems",
  "uniqueItems",
] as const;
const RELATIONSHIP_ENDPOINTS = ["source", "target"] as const;
const typePathPattern = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u;
const number = { kind: "scalar", of: "number" } as const;
const nullValue = { kind: "literal", value: null } as const;

// BDP names a type by its kebab-cased name: `IssueComment` is `issue-comment`.
export function typePathOf(kind: string): string {
  const path = kind
    .replace(/([A-Z]+)([A-Z][a-z])/gu, "$1-$2")
    .replace(/([a-z0-9])([A-Z])/gu, "$1-$2")
    .replace(/[_\s]+/gu, "-")
    .toLowerCase();
  if (!typePathPattern.test(path))
    throw new ValidationError(
      `Kind ${kind} has no BDP type path; ${path} is not kebab-case`,
    );
  return path;
}

function jsonSchemaOf(
  schema: Schema,
  at: string,
): Readonly<Record<string, unknown>> {
  try {
    const { $schema: _dialect, ...document } = z.toJSONSchema(schema, {
      io: "output",
    });
    return document;
  } catch (cause) {
    throw new ValidationError(`${at} has no JSON representation`, { cause });
  }
}

function refinementOf(
  document: Readonly<Record<string, unknown>>,
): Metadata | undefined {
  const keywords = REFINEMENT_KEYWORDS.filter((name) =>
    Object.hasOwn(document, name),
  );
  if (keywords.length === 0) return undefined;
  return metadataSchema.parse(
    Object.fromEntries(keywords.map((name) => [name, document[name]])),
  );
}

function nominal(
  input: Readonly<{
    name: string;
    base: BeadSchema;
    refinement?: Metadata | undefined;
  }>,
): BeadSchema {
  const { name, base, refinement } = input;
  return {
    kind: "nominal",
    name,
    base,
    ...(refinement === undefined ? {} : { refinement }),
  };
}

// The base each JSON Schema scalar type lowers to.
const scalarBases = new Map<unknown, BeadSchema>([
  ["string", { kind: "scalar", of: "string" }],
  ["number", number],
  ["integer", number],
  ["boolean", { kind: "scalar", of: "bool" }],
  ["null", nullValue],
]);

function scalarOf(document: Readonly<Record<string, unknown>>): BeadSchema {
  const refinement = refinementOf(document);
  const format =
    typeof document["format"] === "string" ? document["format"] : undefined;
  const base = scalarBases.get(document["type"]);
  if (base === undefined)
    return { kind: "json-schema", text: JSON.stringify(document) };
  const name =
    format ?? (document["type"] === "integer" ? "integer" : undefined);
  if (name === undefined && refinement === undefined) return base;
  return nominal({ name: name ?? String(document["type"]), base, refinement });
}

function literalOf(value: unknown, at: string): BeadSchema {
  const parsed = jsonValueSchema.safeParse(value);
  if (!parsed.success)
    throw new ValidationError(`${at} has a literal with no JSON value`);
  return { kind: "literal", value: parsed.data };
}

function oneOf(options: ReadonlyArray<BeadSchema>): BeadSchema {
  const [only, ...rest] = options;
  return only !== undefined && rest.length === 0 ?
      only
    : { kind: "union", options };
}

// A wrapper that changes neither the stored value's shape nor whether it is present.
function transparentInner(schema: Schema): Schema | undefined {
  if (schema instanceof z.ZodOptional) return schema.unwrap();
  if (schema instanceof z.ZodDefault) return schema.unwrap();
  if (schema instanceof z.ZodPrefault) return schema.unwrap();
  if (schema instanceof z.ZodReadonly) return schema.unwrap();
  if (schema instanceof z.ZodCatch) return schema.unwrap();
  if (schema instanceof z.ZodNonOptional) return schema.unwrap();
  if (schema instanceof z.ZodPipe) return schema.out;
  return undefined;
}

function recordOf(schema: z.ZodObject, at: string): BeadSchema {
  const { catchall } = schema._zod.def;
  return {
    kind: "record",
    fields: Object.entries<Schema>(schema.shape).map(([name, field]) => ({
      name,
      type: beadSchemaOf(field, `${at}.${name}`),
      required: field._zod.optout !== "optional",
    })),
    open: catchall !== undefined && !(catchall instanceof z.ZodNever),
  };
}

function arrayOf(schema: z.ZodArray, at: string): BeadSchema {
  const base = {
    kind: "array",
    element: beadSchemaOf(schema.element, `${at}[]`),
  } as const;
  const refinement = refinementOf(
    z.toJSONSchema(schema, { io: "output", unrepresentable: "any" }),
  );
  return refinement === undefined ? base : (
      nominal({ name: "array", base, refinement })
    );
}

// Describes the value TypeGraph stores, which is the schema's parsed output.
function beadSchemaOf(schema: Schema, at: string): BeadSchema {
  const dimensions =
    schema instanceof z.ZodType ? getEmbeddingDimensions(schema) : undefined;
  if (dimensions !== undefined)
    return nominal({
      name: "embedding",
      base: { kind: "array", element: number },
      refinement: { minItems: dimensions, maxItems: dimensions },
    });
  const inner = transparentInner(schema);
  if (inner !== undefined) return beadSchemaOf(inner, at);
  if (schema instanceof z.ZodNullable)
    return oneOf([beadSchemaOf(schema.unwrap(), at), nullValue]);
  if (schema instanceof z.ZodLiteral)
    return oneOf([...schema.values].map((value) => literalOf(value, at)));
  if (schema instanceof z.ZodEnum)
    return oneOf(schema.options.map((value) => literalOf(value, at)));
  if (schema instanceof z.ZodObject) return recordOf(schema, at);
  if (schema instanceof z.ZodArray) return arrayOf(schema, at);
  if (schema instanceof z.ZodUnion)
    return oneOf(
      schema.options.map((option, index) =>
        beadSchemaOf(option, `${at}|${String(index)}`),
      ),
    );
  return scalarOf(jsonSchemaOf(schema, at));
}

// BDP's PropertyDeclaration has no `required`; optionality rides the type, as a
// nominal `optional` over the present value's type.
function propertiesOf(
  shape: Shape,
  at: string,
): ReadonlyArray<PropertyDeclaration> {
  return Object.entries(shape).map(([name, field]) => {
    const type = beadSchemaOf(field, `${at}.${name}`);
    return {
      name,
      type:
        field._zod.optout === "optional" ?
          nominal({ name: "optional", base: type })
        : type,
    };
  });
}

export function nodeTypeDef(
  input: Readonly<{ kind: string; shape: Shape }>,
): TypeDef {
  return { properties: propertiesOf(input.shape, input.kind) };
}

function endpointType(paths: ReadonlyArray<string>): BeadSchema {
  return oneOf(
    [...new Set(paths)].map((path) => ({ kind: "type-ref", to: { path } })),
  );
}

// A relationship body carries its `source` and `target` references before its own properties.
export function relationshipTypeDef(
  input: Readonly<{
    kind: string;
    shape: Shape;
    sources: ReadonlyArray<string>;
    targets: ReadonlyArray<string>;
  }>,
): TypeDef {
  const { kind, shape, sources, targets } = input;
  const clash = RELATIONSHIP_ENDPOINTS.find((name) =>
    Object.hasOwn(shape, name),
  );
  if (clash !== undefined)
    throw new ValidationError(
      `Edge kind ${kind} has a ${clash} property, which a BDP relationship reserves`,
    );
  return {
    properties: [
      { name: "source", type: endpointType(sources) },
      { name: "target", type: endpointType(targets) },
      ...propertiesOf(shape, kind),
    ],
  };
}
