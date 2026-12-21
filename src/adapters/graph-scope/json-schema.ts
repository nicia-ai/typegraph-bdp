import { getEmbeddingDimensions } from "@nicia-ai/typegraph/core";
import { z } from "zod";

import {
  ARRAY_FACETS,
  type Declaration,
  SCALAR_FACETS,
} from "../../domain/packages/distribution.ts";
import { compileRegex } from "../../domain/pattern.ts";
import { ValidationError } from "../../errors.ts";

// A kind's Zod schema as BDP declarations, by way of JSON Schema.

// Describes the value TypeGraph stores, which is the schema's parsed output. A
// TypeGraph embedding is a fixed-length number array. Any other type with no
// JSON Schema equivalent refuses the kind.
// A property TypeGraph fills in when a write leaves it out is optional here.
const storedSchema = (schema: z.ZodObject, kind: string): unknown =>
  z.toJSONSchema(schema, {
    io: "output",
    override: ({ zodSchema, jsonSchema }) => {
      if (!(zodSchema instanceof z.ZodObject)) return;
      const { shape } = zodSchema;
      jsonSchema.required = (jsonSchema.required ?? []).filter((name) => {
        const property: unknown = shape[name];
        return !(
          property instanceof z.ZodType && property.safeParse(undefined).success
        );
      });
    },
    unrepresentable: ({ zodSchema, path }) => {
      const dimensions =
        zodSchema instanceof z.ZodType ?
          getEmbeddingDimensions(zodSchema)
        : undefined;
      if (dimensions === undefined)
        throw new ValidationError(
          `${[kind, ...path.filter((step) => step !== "properties")].join(".")} has no JSON representation`,
        );
      return {
        type: "array",
        items: { type: "number" },
        minItems: dimensions,
        maxItems: dimensions,
      };
    },
  });

const jsonSchemaSchema = z.looseObject({
  $ref: z.string().optional(),
  $defs: z.record(z.string(), z.unknown()).optional(),
  type: z.union([z.string(), z.array(z.string())]).optional(),
  description: z.string().optional(),
  const: z.json().optional(),
  enum: z.array(z.json()).optional(),
  anyOf: z.array(z.unknown()).optional(),
  oneOf: z.array(z.unknown()).optional(),
  properties: z.record(z.string(), z.unknown()).optional(),
  required: z.array(z.string()).optional(),
  additionalProperties: z.unknown().optional(),
  items: z.unknown().optional(),
  prefixItems: z.array(z.unknown()).optional(),
  pattern: z.string().optional(),
});
type JsonSchema = z.output<typeof jsonSchemaSchema>;

const ANY: Declaration = { type: "any" };
// Keywords with no counterpart among BDP declarations.
const INEXPRESSIBLE = ["allOf", "not"];
const DEFINITION = /^#\/\$defs\/(?<name>[A-Za-z0-9_-]+)$/u;

// What a kind's JSON Schema declares: its own members, and the named schemas a
// recursive part of it refers to.
export type KindDeclaration = Readonly<{
  members: Pick<Declaration, "properties" | "additionalProperties">;
  schemas: Readonly<Record<string, Declaration>>;
}>;

export function declareKind(
  kind: string,
  schema: z.ZodObject,
): KindDeclaration {
  const source = jsonSchemaSchema.parse(storedSchema(schema, kind));
  const nameOf = (definition: string): string => `${kind}_${definition}`;
  const { properties = {}, additionalProperties } = recordDeclaration(
    source,
    nameOf,
  );
  return {
    members: {
      properties,
      // A bead body admits extra members of any type or none.
      ...(additionalProperties === undefined ?
        {}
      : { additionalProperties: ANY }),
    },
    schemas: Object.fromEntries(
      Object.entries(source.$defs ?? {}).map(([name, definition]) => [
        nameOf(name),
        declarationOf(definition, nameOf),
      ]),
    ),
  };
}

type NameOf = (definition: string) => string;

// A JSON Schema as a declaration. One that a declaration cannot express widens
// to `any`, so every stored value still satisfies its published type.
function declarationOf(source: unknown, nameOf: NameOf): Declaration {
  const schema = jsonSchemaSchema.safeParse(source);
  if (
    !schema.success ||
    INEXPRESSIBLE.some((name) => Object.hasOwn(schema.data, name))
  )
    return ANY;
  const { $ref, const: constant, enum: values, anyOf, oneOf } = schema.data;
  if ($ref !== undefined) {
    const definition = DEFINITION.exec($ref)?.groups?.["name"];
    return definition === undefined ? ANY : { type: nameOf(definition) };
  }
  if (constant !== undefined) return { const: constant };
  if (values !== undefined)
    return { anyOf: values.map((value) => ({ const: value })) };
  const options = anyOf ?? oneOf;
  if (options !== undefined)
    return { anyOf: options.map((option) => declarationOf(option, nameOf)) };
  const { type } = schema.data;
  return Array.isArray(type) ?
      { anyOf: type.map((one) => typedDeclaration(schema.data, one, nameOf)) }
    : typedDeclaration(schema.data, type, nameOf);
}

function typedDeclaration(
  schema: JsonSchema,
  type: string | undefined,
  nameOf: NameOf,
): Declaration {
  switch (type) {
    case "string":
    case "number":
    case "integer":
      return { type, ...facetsOf(schema, SCALAR_FACETS) };
    case "boolean":
      return { type: "bool" };
    case "null":
      return { const: null };
    case "array":
      return {
        type: "array",
        items: itemsOf(schema, nameOf),
        ...facetsOf(schema, ARRAY_FACETS),
      };
    case "object":
      return recordDeclaration(schema, nameOf);
    case undefined:
    default:
      return ANY;
  }
}

// A tuple's places have types of their own, which an array can only offer to
// every item.
function itemsOf(
  { items, prefixItems }: JsonSchema,
  nameOf: NameOf,
): Declaration {
  const rest = items === undefined ? [] : [items];
  const [only = ANY, ...others] = [...(prefixItems ?? []), ...rest].map(
    (item) => declarationOf(item, nameOf),
  );
  return others.length === 0 ? only : { anyOf: [only, ...others] };
}

function recordDeclaration(schema: JsonSchema, nameOf: NameOf): Declaration {
  const { properties = {}, required = [], additionalProperties } = schema;
  const needed = new Set(required);
  return {
    properties: Object.fromEntries(
      Object.entries(properties).map(([name, property]) => {
        const description =
          jsonSchemaSchema.safeParse(property).data?.description;
        return [
          name,
          {
            ...declarationOf(property, nameOf),
            ...(needed.has(name) ? {} : { optional: true }),
            ...(description === undefined ? {} : { about: description }),
          },
        ];
      }),
    ),
    ...(additionalProperties === false ?
      {}
    : {
        additionalProperties:
          additionalProperties === undefined ? ANY : (
            declarationOf(additionalProperties, nameOf)
          ),
      }),
  };
}

// The facets a schema sets, less a pattern BDP's matcher does not accept.
const facetsOf = (
  schema: JsonSchema,
  names: ReadonlyArray<string>,
): Readonly<Record<string, unknown>> =>
  Object.fromEntries(
    names.flatMap((name) => {
      const value = schema[name];
      return (
          value === undefined ||
            (name === "pattern" &&
              (typeof value !== "string" || !compileRegex(value).ok))
        ) ?
          []
        : [[name, value]];
    }),
  );
