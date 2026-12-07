import { getEmbeddingDimensions } from "@nicia-ai/typegraph/core";
import { z } from "zod";

import { ValidationError } from "../../errors.ts";

// A kind's definition: the JSON Schema of the body its resources carry.
export type TypeSchema = Readonly<Record<string, unknown>>;

type ObjectSchema = z.ZodObject;

export const JSON_SCHEMA_DIALECT =
  "https://json-schema.org/draft/2020-12/schema";
const RELATIONSHIP_ENDPOINTS = ["source", "target"] as const;
const typePathPattern = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u;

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

// Describes the value TypeGraph stores, which is the schema's parsed output. A
// TypeGraph embedding is a fixed-length number array; any other type with no
// JSON Schema equivalent refuses the kind.
function typeSchemaOf(schema: ObjectSchema, kind: string): TypeSchema {
  const { $schema: _dialect, ...document } = z.toJSONSchema(schema, {
    io: "output",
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
  return document;
}

export function nodeTypeSchema(
  input: Readonly<{ kind: string; schema: ObjectSchema }>,
): TypeSchema {
  return typeSchemaOf(input.schema, input.kind);
}

// A reference to a node of one of the given types. A node's id is
// `{type}/{key}`, so its type path prefixes the referenced id.
function endpointSchema(paths: ReadonlyArray<string>): ObjectSchema {
  const alternatives = [...new Set(paths)].join("|");
  return z.strictObject({
    id: z.string().regex(new RegExp(`^(?:${alternatives})/`, "u")),
  });
}

// A relationship body carries its `source` and `target` references beside its
// own properties.
export function relationshipTypeSchema(
  input: Readonly<{
    kind: string;
    schema: ObjectSchema;
    sources: ReadonlyArray<string>;
    targets: ReadonlyArray<string>;
  }>,
): TypeSchema {
  const { kind, schema, sources, targets } = input;
  const clash = RELATIONSHIP_ENDPOINTS.find((name) =>
    Object.hasOwn(schema.shape, name),
  );
  if (clash !== undefined)
    throw new ValidationError(
      `Edge kind ${kind} has a ${clash} property, which a BDP relationship reserves`,
    );
  return typeSchemaOf(
    schema.extend({
      source: endpointSchema(sources),
      target: endpointSchema(targets),
    }),
    kind,
  );
}
