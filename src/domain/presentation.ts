import type { JsonValue } from "../contracts.ts";
import type { BeadSchema } from "../contracts/model.ts";
import { isJsonArray, memberOf } from "./json.ts";
import { renderDocument, renderResourceRow, renderRow } from "./markdown.ts";
import type { Catalog } from "./packages/catalog.ts";
import { definitionOf } from "./packages/resolution.ts";
import { relationshipSchemas } from "./references.ts";

// Markdown for what a read or a Call returns. A representation shows its body
// under its installed type, and none of the envelope around it.

type Scene = Readonly<{ catalog: Catalog; base: string }>;

const ANY: BeadSchema = { kind: "any" };
const ENVELOPE = ["id", "type", "body"] as const;

// The body schema of a whole or projected representation.
function bodySchemaOf(catalog: Catalog, representation: JsonValue): BeadSchema {
  const type = memberOf(representation, "type");
  const authority = memberOf(representation, "authority");
  if (typeof type !== "string") return ANY;
  const definition = definitionOf(catalog, {
    type,
    ...(typeof authority === "string" ? { authority } : {}),
  });
  return definition.kind === "installed" ? definition.type.schema : ANY;
}

export function presentResource(
  { catalog, base }: Scene,
  representation: JsonValue,
): string {
  return renderDocument({
    schema: bodySchemaOf(catalog, representation),
    value: memberOf(representation, "body") ?? {},
    base,
    relationships: relationshipSchemas(catalog),
  });
}

// Whether a declared result is a representation rather than a plain record.
const isRepresentation = (schema: BeadSchema): boolean =>
  schema.kind === "record" &&
  ENVELOPE.every((name) =>
    schema.properties.some((property) => property.name === name),
  );

function presentItem(
  scene: Scene,
  schema: BeadSchema,
  item: JsonValue,
): string {
  const { catalog, base } = scene;
  const relationships = relationshipSchemas(catalog);
  const id = memberOf(memberOf(item, "id"), "id");
  return isRepresentation(schema) && typeof id === "string" ?
      renderResourceRow({
        schema: bodySchemaOf(catalog, item),
        id,
        body: memberOf(item, "body"),
        base,
        relationships,
      })
    : renderRow({ schema, value: item, base, relationships });
}

export function presentSuccess(
  scene: Scene,
  schema: BeadSchema,
  value: JsonValue,
): string {
  if (isJsonArray(value)) {
    const element = "element" in schema ? schema.element : ANY;
    return value
      .map((item) => `- ${presentItem(scene, element, item)}\n`)
      .join("");
  }
  return isRepresentation(schema) ?
      presentResource(scene, value)
    : renderDocument({
        schema,
        value,
        base: scene.base,
        relationships: relationshipSchemas(scene.catalog),
      });
}
