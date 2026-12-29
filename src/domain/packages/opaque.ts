import { z } from "zod";

import type { JsonValue, Metadata } from "../../contracts.ts";
import type { BeadSchema } from "../../contracts/model.ts";
import { AppError } from "../../errors.ts";
import { parseJson } from "../../parsing.ts";
import { requireDefined } from "../../result.ts";
import { isJsonArray, isJsonObject } from "../json.ts";

// Checks a value against a JSON Schema a declaration carries as text.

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

// Why a value does not satisfy an opaque schema.
export function opaqueProblem(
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
