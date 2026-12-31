import type { JsonValue } from "../../contracts.ts";
import type { BeadSchema } from "../../contracts/model.ts";
import { isDisjoint, type Shapes } from "./unions.ts";

// The schema of a property that is declared again over an inherited one, which
// is held to both.

export function intersected(
  schemas: Shapes,
  parent: BeadSchema,
  schema: BeadSchema,
): BeadSchema {
  if (isDisjoint(schemas, schema, parent)) return { kind: "never" };
  const tag = parent.kind === "d-u" ? onlyTag(schema) : undefined;
  const arms =
    parent.kind === "d-u" ? parent.arms.filter((arm) => arm.tag === tag) : [];
  return arms.length === 0 ? schema : { kind: "d-u", arms };
}

function onlyTag(schema: BeadSchema): JsonValue | undefined {
  if (
    schema.kind !== "record" ||
    schema.additionalProperties?.kind !== "any" ||
    schema.properties.length !== 1
  )
    return undefined;
  const [property] = schema.properties;
  return property?.name === "kind" && property.type.kind === "literal" ?
      property.type.value
    : undefined;
}
