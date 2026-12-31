import { getEmbeddingDimensions } from "@nicia-ai/typegraph/core";
import { z } from "zod";

import { TUPLE_MINIMUM } from "../../contracts/model.ts";
import {
  ARRAY_FACETS,
  type Declaration,
  SCALAR_FACETS,
} from "../../domain/packages/distribution.ts";
import { ValidationError } from "../../errors.ts";

// A kind's Zod schema as BDP declarations, by way of JSON Schema.

// A declaration keeps every constraint its schema states. A schema it cannot
// keep refuses the kind, by the path to it, and is never widened to `any`.

type SchemaPath = ReadonlyArray<string | number>;

const inexpressible = (path: SchemaPath, detail: string): ValidationError =>
  new ValidationError(
    `${path.filter((step) => step !== "properties").join(".")} ${detail}`,
  );

const checkSchema = z.object({
  _zod: z.object({
    def: z.object({
      pattern: z.instanceof(RegExp).optional(),
      checks: z.array(z.unknown()).optional(),
    }),
  }),
});
const patternsOf = (check: unknown): ReadonlyArray<RegExp> => {
  const { pattern, checks = [] } =
    checkSchema.safeParse(check).data?._zod.def ?? {};
  return [
    ...(pattern === undefined ? [] : [pattern]),
    ...checks.flatMap(patternsOf),
  ];
};
const CHANGES_MEANING = /[ims]/u;

// What Zod leaves out of the JSON Schema it writes without a word: the flags of
// a pattern, and that an exclusive union takes one option alone.
function refuseUnspoken(schema: unknown, path: SchemaPath): void {
  const flagged = patternsOf(schema).find(({ flags }) =>
    CHANGES_MEANING.test(flags),
  );
  if (flagged !== undefined)
    throw inexpressible(
      path,
      `matches ${String(flagged)}, and a published pattern has no flags`,
    );
  if (schema instanceof z.ZodXor)
    throw inexpressible(path, "takes exactly one of its options, not any");
}

// Describes the value TypeGraph stores, which is the schema's parsed output. A
// TypeGraph embedding is a fixed-length number array. Any other type with no
// JSON Schema equivalent refuses the kind.
// A property TypeGraph fills in when a write leaves it out is optional here.
const storedSchema = (schema: z.ZodObject, kind: string): unknown =>
  z.toJSONSchema(schema, {
    io: "output",
    override: ({ zodSchema, jsonSchema, path }) => {
      refuseUnspoken(zodSchema, [kind, ...path]);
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
        throw inexpressible([kind, ...path], "has no JSON representation");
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
  allOf: z.array(z.unknown()).optional(),
  properties: z.record(z.string(), z.unknown()).optional(),
  propertyNames: z.unknown().optional(),
  required: z.array(z.string()).optional(),
  additionalProperties: z.unknown().optional(),
  items: z.unknown().optional(),
  prefixItems: z.array(z.unknown()).optional(),
  minItems: z.number().optional(),
  maxItems: z.number().optional(),
  pattern: z.string().optional(),
});
type JsonSchema = z.output<typeof jsonSchemaSchema>;

const ANY: Declaration = { type: "any" };
const NEVER: Declaration = { type: "never" };
// Assertions with no counterpart among BDP declarations.
const INEXPRESSIBLE = [
  "not",
  "if",
  "then",
  "else",
  "contains",
  "patternProperties",
  "minProperties",
  "maxProperties",
  "dependentRequired",
  "dependentSchemas",
  "unevaluatedItems",
  "unevaluatedProperties",
];
const DEFINITION = /^#\/\$defs\/(?<name>[A-Za-z0-9_-]+)$/u;
// How JSON Schema refers to the whole document, and what that is named here.
const WHOLE = "#";
const WHOLE_NAME = "_whole";

// What a kind's JSON Schema declares: its own members, and the named schemas a
// recursive part of it refers to.
export type KindDeclaration = Readonly<{
  members: Pick<Declaration, "properties" | "additionalProperties">;
  schemas: Readonly<Record<string, Declaration>>;
}>;

// A part of a kind's schema, where it stands, and how a definition is named.
type Part = Readonly<{
  source: unknown;
  path: SchemaPath;
  nameOf: (definition: string) => string;
}>;

const partOf = (
  { path, nameOf }: Part,
  source: unknown,
  ...steps: SchemaPath
): Part => ({ source, path: [...path, ...steps], nameOf });

export function declareKind(
  kind: string,
  schema: z.ZodObject,
): KindDeclaration {
  const stored = storedSchema(schema, kind);
  const source = jsonSchemaSchema.parse(stored);
  const names = new Set<string>();
  const whole: Part = {
    source: stored,
    path: [kind],
    nameOf: (definition) => {
      names.add(definition);
      return `${kind}_${definition}`;
    },
  };
  const { properties = {}, additionalProperties } = recordDeclaration(
    whole,
    source,
  );
  const members = {
    properties,
    ...(additionalProperties === undefined ? {} : { additionalProperties }),
  };
  const schemas = Object.entries(source.$defs ?? {}).map(
    ([name, definition]) =>
      [
        whole.nameOf(name),
        declarationOf(partOf(whole, definition, name)),
      ] as const,
  );
  return {
    members,
    schemas: {
      ...Object.fromEntries(schemas),
      ...(names.has(WHOLE_NAME) ? { [whole.nameOf(WHOLE_NAME)]: members } : {}),
    },
  };
}

function declarationOf(part: Part): Declaration {
  const { source, path, nameOf } = part;
  if (source === false) return NEVER;
  if (source === true) return ANY;
  const schema = jsonSchemaSchema.parse(source);
  if (isNever(schema)) return NEVER;
  const keyword = INEXPRESSIBLE.find((name) => Object.hasOwn(schema, name));
  if (keyword !== undefined)
    throw inexpressible(path, `uses ${keyword}, which BDP cannot express`);
  const { $ref, const: constant, enum: values, anyOf, oneOf } = schema;
  if ($ref !== undefined) {
    const name =
      $ref === WHOLE ? WHOLE_NAME : DEFINITION.exec($ref)?.groups?.["name"];
    if (name === undefined)
      throw inexpressible(path, `refers to ${$ref}, which cannot be a name`);
    return { type: nameOf(name) };
  }
  if (constant !== undefined) return { const: constant };
  if (values !== undefined)
    return { anyOf: values.map((value) => ({ const: value })) };
  const options = anyOf ?? oneOf;
  if (options !== undefined)
    return {
      anyOf: options.map((option, index) =>
        declarationOf(partOf(part, option, index)),
      ),
    };
  const { type } = schema;
  return Array.isArray(type) ?
      { anyOf: type.map((one) => typedDeclaration(part, schema, one)) }
    : typedDeclaration(part, schema, type);
}

// Zod writes `never` as the negation of everything.
const isNever = ({ not }: JsonSchema): boolean =>
  z.strictObject({}).safeParse(not).success;

function typedDeclaration(
  part: Part,
  schema: JsonSchema,
  type: string | undefined,
): Declaration {
  if (schema.allOf !== undefined && type !== "string")
    throw inexpressible(part.path, "is an intersection BDP cannot express");
  switch (type) {
    case "string":
      return {
        type,
        ...facetsOf(schema, SCALAR_FACETS),
        ...patternOf(part, schema),
      };
    case "number":
    case "integer":
      return { type, ...facetsOf(schema, SCALAR_FACETS) };
    case "boolean":
      return { type: "bool" };
    case "null":
      return { const: null };
    case "array":
      return arrayDeclaration(part, schema);
    case "object":
      return recordDeclaration(part, schema);
    case undefined:
      return ANY;
    default:
      throw inexpressible(part.path, `is a ${type}, which BDP cannot express`);
  }
}

const onlyPattern = z.strictObject({ pattern: z.string() });
const BACKREFERENCE = /\\(?:[1-9]|k<)/u;

// The one pattern a string is held to. Several become one that looks ahead for
// each, since a pattern is found anywhere in its text.
function patternOf(
  { path }: Part,
  { pattern, allOf = [] }: JsonSchema,
): Pick<Declaration, "pattern"> {
  const patterns = [
    ...(pattern === undefined ? [] : [pattern]),
    ...allOf.map((other) => {
      const parsed = onlyPattern.safeParse(other);
      if (parsed.success) return parsed.data.pattern;
      throw inexpressible(path, "is an intersection BDP cannot express");
    }),
  ];
  const [only, second] = patterns;
  if (only === undefined) return {};
  if (second !== undefined && patterns.some((one) => BACKREFERENCE.test(one)))
    throw inexpressible(path, "joins patterns that refer back to a group");
  const whole =
    second === undefined ? only : (
      `^${patterns.map((one) => `(?=[^]*?(?:${one}))`).join("")}`
    );
  if (!isPattern(whole))
    throw inexpressible(path, `matches ${only}, which is no Unicode pattern`);
  return { pattern: whole };
}

// Whether a pattern reads as BDP reads one, which is with Unicode semantics.
function isPattern(pattern: string): boolean {
  try {
    return new RegExp(pattern, "u").source !== "";
  } catch (error) {
    if (error instanceof SyntaxError) return false;
    throw error;
  }
}

// A tuple has every one of its places and no more. A shorter one is an array.
function arrayDeclaration(part: Part, schema: JsonSchema): Declaration {
  const { items, prefixItems } = schema;
  if (prefixItems === undefined)
    return {
      type: "array",
      items: items === undefined ? ANY : declarationOf(partOf(part, items)),
      ...facetsOf(schema, ARRAY_FACETS),
    };
  const { length } = prefixItems;
  const { minItems = 0, maxItems = Number.POSITIVE_INFINITY } = schema;
  if (minItems !== length || maxItems !== length)
    throw inexpressible(
      part.path,
      "is a tuple with optional places or an open tail, which BDP cannot express",
    );
  const elements = prefixItems.map((place, index) =>
    declarationOf(partOf(part, place, index)),
  );
  return length < TUPLE_MINIMUM ?
      {
        type: "array",
        items: elements[0] ?? NEVER,
        minItems: length,
        maxItems: length,
      }
    : { type: "tuple", elements };
}

const nameSchema = z.looseObject({
  type: z.literal("string"),
  enum: z.array(z.string()).optional(),
});

// The keys a record is limited to, or nothing where any will do.
function keysOf(
  { path }: Part,
  { propertyNames }: JsonSchema,
): ReadonlyArray<string> | undefined {
  if (propertyNames === undefined) return undefined;
  const names = nameSchema.safeParse(propertyNames);
  const { type: _type, enum: keys, ...others } = names.data ?? {};
  if (!names.success || Object.keys(others).length > 0)
    throw inexpressible(path, "constrains its keys, which BDP cannot express");
  return keys;
}

function recordDeclaration(part: Part, schema: JsonSchema): Declaration {
  const { required = [], additionalProperties } = schema;
  const keys = keysOf(part, schema);
  const properties =
    keys === undefined ?
      (schema.properties ?? {})
    : Object.fromEntries(keys.map((key) => [key, additionalProperties ?? {}]));
  const needed = new Set(required);
  return {
    properties: Object.fromEntries(
      Object.entries(properties).map(([name, property]) => {
        const description =
          jsonSchemaSchema.safeParse(property).data?.description;
        return [
          name,
          {
            ...declarationOf(partOf(part, property, name)),
            ...(needed.has(name) ? {} : { optional: true }),
            ...(description === undefined ? {} : { about: description }),
          },
        ];
      }),
    ),
    ...(additionalProperties === false || keys !== undefined ?
      {}
    : {
        additionalProperties:
          additionalProperties === undefined ? ANY : (
            declarationOf(partOf(part, additionalProperties))
          ),
      }),
  };
}

const facetsOf = (
  schema: JsonSchema,
  names: ReadonlyArray<string>,
): Readonly<Record<string, unknown>> =>
  Object.fromEntries(
    names.flatMap((name) => {
      const value = schema[name];
      return value === undefined ? [] : [[name, value]];
    }),
  );
