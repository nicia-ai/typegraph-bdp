import type { JsonValue, Metadata } from "../contracts.ts";
import type { BeadSchema, RecordSchema } from "../contracts/model.ts";
import { isJsonArray, isJsonObject, memberOf } from "./json.ts";
import {
  type Rendering,
  renderResource,
  renderResourceRow,
  renderRow,
  renderValue,
  withFrontMatter,
} from "./markdown.ts";
import { CORE } from "./packages/authorities.ts";
import type { Catalog } from "./packages/catalog.ts";
import { definitionOf } from "./packages/resolution.ts";
import { resolved } from "./packages/schemas.ts";

// Markdown for what a read or a Call returns, each representation shown under
// its installed type.

type Scene = Readonly<{ catalog: Catalog; base: string }>;

const ANY: BeadSchema = { kind: "any" };

export const REPRESENTATION: BeadSchema = { kind: "rep", body: ANY };

const renderingOf = ({ catalog, base }: Scene): Rendering => ({
  base,
  schemas: catalog.schemas,
});

// The body schema of a whole or projected representation.
function bodySchemaOf(
  catalog: Catalog,
  representation: JsonValue,
): RecordSchema | undefined {
  const type = memberOf(representation, "type");
  const authority = memberOf(representation, "authority");
  if (typeof type !== "string") return undefined;
  const definition = definitionOf(catalog, {
    type,
    ...(typeof authority === "string" ? { authority } : {}),
  });
  return definition.kind === "installed" ? definition.type.schema : undefined;
}

export const presentResource = (
  scene: Scene,
  representation: Metadata,
): string =>
  renderResource({
    record: bodySchemaOf(scene.catalog, representation),
    representation,
    ...renderingOf(scene),
  });

// Core returns whole or projected resources as a named record of its own.
const isRepresentation = (catalog: Catalog, schema: BeadSchema): boolean =>
  resolved(catalog.schemas, schema).kind === "rep" ||
  (schema.kind === "type-ref" &&
    schema.id.authority === CORE &&
    schema.id.memberName === "ProjectedResource");

function presentItem(
  scene: Scene,
  schema: BeadSchema,
  item: JsonValue,
): string {
  const id = memberOf(memberOf(item, "id"), "id");
  return isRepresentation(scene.catalog, schema) && typeof id === "string" ?
      renderResourceRow({
        schema: bodySchemaOf(scene.catalog, item) ?? ANY,
        id,
        body: memberOf(item, "body"),
        ...renderingOf(scene),
      })
    : renderRow({ schema, value: item, ...renderingOf(scene) });
}

// What a collection's items are declared as.
export function elementOf(catalog: Catalog, schema: BeadSchema): BeadSchema {
  const shape = resolved(catalog.schemas, schema);
  return "element" in shape ? shape.element : ANY;
}

export const presentRows = (
  scene: Scene,
  element: BeadSchema,
  items: ReadonlyArray<JsonValue>,
): string =>
  items.map((item) => `- ${presentItem(scene, element, item)}\n`).join("");

// The value of a successful Call, told apart by what the Call declares.
export function presentSuccess(
  scene: Scene,
  schema: BeadSchema,
  value: JsonValue,
): string {
  if (isJsonArray(value))
    return withFrontMatter(
      value,
      presentRows(scene, elementOf(scene.catalog, schema), value),
    );
  return isRepresentation(scene.catalog, schema) && isJsonObject(value) ?
      presentResource(scene, value)
    : renderValue({ schema, value, ...renderingOf(scene) });
}
