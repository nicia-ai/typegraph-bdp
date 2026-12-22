import type { JsonValue, Metadata } from "../contracts.ts";
import type { BeadSchema } from "../contracts/model.ts";
import { isJsonArray, isJsonObject, memberOf } from "./json.ts";
import {
  renderDocument,
  renderResourceRow,
  renderRow,
  withFrontMatter,
} from "./markdown.ts";
import type { Catalog } from "./packages/catalog.ts";
import { definitionOf } from "./packages/resolution.ts";
import { relationshipSchemas } from "./references.ts";

// Markdown for what a read or a Call returns. A representation keeps its
// envelope in front matter and is summarized under its installed type.

type Scene = Readonly<{ catalog: Catalog; base: string }>;

const ANY: BeadSchema = { kind: "any" };
const ENVELOPE = ["id", "type", "body"] as const;

export const REPRESENTATION: BeadSchema = {
  kind: "record",
  properties: ENVELOPE.map((name) => ({ name, type: ANY, required: true })),
  open: true,
};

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
  representation: Metadata,
): string | undefined {
  return renderDocument({
    schema: bodySchemaOf(catalog, representation),
    value: memberOf(representation, "body") ?? {},
    envelope: representation,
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

// What a collection's items are declared as.
export const elementOf = (schema: BeadSchema): BeadSchema =>
  "element" in schema ? schema.element : ANY;

export const presentRows = (
  scene: Scene,
  element: BeadSchema,
  items: ReadonlyArray<JsonValue>,
): string =>
  items.map((item) => `- ${presentItem(scene, element, item)}\n`).join("");

// A successful value, or undefined when Markdown cannot hold it whole.
export function presentSuccess(
  scene: Scene,
  schema: BeadSchema,
  value: JsonValue,
): string | undefined {
  if (isJsonArray(value)) {
    return withFrontMatter(value, presentRows(scene, elementOf(schema), value));
  }
  return isRepresentation(schema) && isJsonObject(value) ?
      presentResource(scene, value)
    : renderDocument({
        schema,
        value,
        base: scene.base,
        relationships: relationshipSchemas(scene.catalog),
      });
}
