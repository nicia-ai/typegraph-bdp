import {
  type JsonValue,
  type LiveResource,
  type Resource,
  type ResourceRef,
  resourceRefSchema,
} from "../contracts.ts";
import type { BeadSchema, RecordSchema, TypeRef } from "../contracts/model.ts";
import { assertNever } from "../result.ts";
import {
  encodePointer,
  isJsonArray,
  isJsonObject,
  memberOf,
  withMember,
} from "./json.ts";
import type { Catalog } from "./packages/catalog.ts";
import type { InstalledType } from "./packages/descriptors.ts";
import { RELATIONSHIP_TAG } from "./packages/extension.ts";
import {
  type Relationship,
  typeKey,
  valueSchemaOf,
} from "./packages/relationships.ts";
import { valueProblem } from "./packages/value.ts";

// The references a body stores at the places its type declares. A
// reference-shaped literal inside open JSON is not one of them.

const SOURCE = "source";
const TARGET = "target";

export type Occurrence = Readonly<{
  // Where the reference stands in the owner's body.
  pointer: string;
  // The declared property names leading to it.
  path: string;
  target: ResourceRef;
  relationship?: Relationship;
  // A target type the schema enforces on an ordinary reference.
  to?: TypeRef;
}>;

type Place = Readonly<{
  schema: BeadSchema;
  value: JsonValue;
  at: ReadonlyArray<string>;
  path: ReadonlyArray<string>;
}>;

// A computed inverse repeats references other owners store, so it adds none.
const storedProperties = ({
  properties,
}: RecordSchema): RecordSchema["properties"] =>
  properties.filter(({ access }) => access !== "computed");

export const relationshipSchemas =
  (catalog: Catalog) =>
  (type: TypeRef): RecordSchema => {
    const relationship = relationshipOf(catalog, type);
    return relationship === undefined ?
        { kind: "record", properties: [], open: false }
      : valueSchemaOf(relationship);
  };

const relationshipOf = (
  catalog: Catalog,
  type: TypeRef,
): Relationship | undefined => catalog.relationships.get(typeKey(type));

// The concrete relationship a stored link belongs to. One of an abstract family
// says so in its tag, and one that does not stays abstract.
function occurringAs(
  catalog: Catalog,
  type: TypeRef,
  link: JsonValue,
): Relationship | undefined {
  const declared = relationshipOf(catalog, type);
  const tag = memberOf(link, RELATIONSHIP_TAG);
  const tagged = typeof tag === "string" ? declared?.tags?.get(tag) : undefined;
  return tagged === undefined ? declared : relationshipOf(catalog, tagged);
}

export const installedTypeOf = (
  catalog: Catalog,
  { type, authority }: Pick<Resource, "type" | "authority">,
): InstalledType | undefined =>
  authority === undefined ? undefined : (
    catalog.types.get(typeKey({ type, authority }))
  );

export function occurrencesOf(
  catalog: Catalog,
  resource: LiveResource,
): ReadonlyArray<Occurrence> {
  const type = installedTypeOf(catalog, resource);
  return type === undefined ?
      []
    : occurrencesAt(catalog, {
        schema: type.schema,
        value: resource.body,
        at: [],
        path: [],
      });
}

function occurrencesAt(
  catalog: Catalog,
  place: Place,
): ReadonlyArray<Occurrence> {
  const { schema, value, at, path } = place;
  const found = (
    reference: JsonValue | undefined,
    where: ReadonlyArray<string>,
    rest: Pick<Occurrence, "relationship" | "to">,
  ): ReadonlyArray<Occurrence> => {
    const target = resourceRefSchema.safeParse(reference);
    return target.success ?
        [
          {
            pointer: encodePointer(where),
            path: path.join("/"),
            target: target.data,
            ...rest,
          },
        ]
      : [];
  };
  const members = (
    record: RecordSchema,
    skip: ReadonlyArray<string> = [],
  ): ReadonlyArray<Occurrence> =>
    storedProperties(record).flatMap(({ name, type }) => {
      const member = skip.includes(name) ? undefined : memberOf(value, name);
      return member === undefined ?
          []
        : occurrencesAt(catalog, {
            schema: type,
            value: member,
            at: [...at, name],
            path: [...path, name],
          });
    });
  switch (schema.kind) {
    case "ref":
      return found(value, at, schema.to === undefined ? {} : { to: schema.to });
    case "link": {
      const relationship = occurringAs(catalog, schema.relationship, value);
      if (relationship === undefined) return [];
      return schema.compact ?
          found(value, at, { relationship })
        : [
            ...found(memberOf(value, TARGET), [...at, TARGET], {
              relationship,
            }),
            ...members(relationship.schema, [SOURCE, TARGET]),
          ];
    }
    case "record":
      return members(schema);
    case "array":
    case "set":
      return isJsonArray(value) ?
          value.flatMap((item, index) =>
            occurrencesAt(catalog, {
              schema: schema.element,
              value: item,
              at: [...at, String(index)],
              path,
            }),
          )
        : [];
    case "d-u":
    case "union": {
      const chosen = chosenSchema(catalog, schema, value);
      return chosen === undefined ?
          []
        : occurrencesAt(catalog, { ...place, schema: chosen });
    }
    case "any":
    case "literal":
    case "scalar":
    case "json-type":
    case "sequence":
    case "stream":
      return [];
    default:
      return assertNever(schema);
  }
}

// The alternative a value was written as.
function chosenSchema(
  catalog: Catalog,
  schema: Extract<BeadSchema, { kind: "d-u" | "union" }>,
  value: JsonValue,
): BeadSchema | undefined {
  if (schema.kind === "d-u")
    return schema.arms.find(({ tag }) => tag === memberOf(value, "kind"))
      ?.payload;
  return schema.options.find(
    (option) =>
      valueProblem({
        schema: option,
        value,
        relationships: relationshipSchemas(catalog),
      }) === undefined,
  );
}

// Every reference path an installed bead type declares.
export function declaredPaths(catalog: Catalog): ReadonlySet<string> {
  const walk = (
    schema: BeadSchema,
    path: ReadonlyArray<string>,
    within: ReadonlySet<string>,
  ): ReadonlyArray<string> => {
    const members = (
      record: RecordSchema,
      inside: ReadonlySet<string>,
    ): ReadonlyArray<string> =>
      storedProperties(record).flatMap(({ name, type }) =>
        name === SOURCE || name === TARGET ?
          inside === within ?
            walk(type, [...path, name], inside)
          : []
        : walk(type, [...path, name], inside),
      );
    switch (schema.kind) {
      case "ref":
        return [path.join("/")];
      case "link": {
        const relationship = relationshipOf(catalog, schema.relationship);
        const key = typeKey(schema.relationship);
        return relationship === undefined || schema.compact || within.has(key) ?
            [path.join("/")]
          : [
              path.join("/"),
              ...members(relationship.schema, new Set([...within, key])),
            ];
      }
      case "record":
        return members(schema, within);
      case "array":
      case "set":
        return walk(schema.element, path, within);
      case "union":
        return schema.options.flatMap((option) => walk(option, path, within));
      case "d-u":
        return schema.arms.flatMap(({ payload }) =>
          payload === undefined ? [] : walk(payload, path, within),
        );
      case "any":
      case "literal":
      case "scalar":
      case "json-type":
      case "sequence":
      case "stream":
        return [];
      default:
        return assertNever(schema);
    }
  };
  const none: ReadonlySet<string> = new Set();
  return new Set(
    [...catalog.types.values()].flatMap(({ schema }) => walk(schema, [], none)),
  );
}

// The local identity a reference names, or nothing for one in another scope.
export const localTarget = ({ scope, id }: ResourceRef): string | undefined =>
  scope === undefined || scope === null ? id : undefined;

type LinkEdit = (link: JsonValue) => JsonValue;

// Every stored link names its owner on a read.
export function withLinkSources<R extends Resource>(
  catalog: Catalog,
  resource: R,
): R {
  return editLinks(catalog, resource, (link) =>
    isJsonObject(link) ?
      withMember(link, SOURCE, {
        id: resource.id.id,
        ...(resource.id.rev === undefined ? {} : { rev: resource.id.rev }),
      })
    : link,
  );
}

// The links as they are stored, without the owner a read adds.
export function withoutLinkSources<R extends Resource>(
  catalog: Catalog,
  resource: R,
): R {
  return editLinks(catalog, resource, (link) =>
    isJsonObject(link) ?
      Object.fromEntries(
        Object.entries(link).filter(([name]) => name !== SOURCE),
      )
    : link,
  );
}

function editLinks<R extends Resource>(
  catalog: Catalog,
  resource: R,
  edit: LinkEdit,
): R {
  const type = installedTypeOf(catalog, resource);
  if (type === undefined || resource.retired === true) return resource;
  const walk = (schema: BeadSchema, value: JsonValue): JsonValue => {
    const members = (record: RecordSchema, held: JsonValue): JsonValue =>
      record.properties.reduce<JsonValue>((edited, { name, type: member }) => {
        const child = memberOf(edited, name);
        return child === undefined || !isJsonObject(edited) ?
            edited
          : withMember(edited, name, walk(member, child));
      }, held);
    switch (schema.kind) {
      case "link": {
        const relationship = relationshipOf(catalog, schema.relationship);
        return schema.compact || relationship === undefined ?
            value
          : members(relationship.schema, edit(value));
      }
      case "record":
        return members(schema, value);
      case "array":
      case "set":
        return isJsonArray(value) ?
            value.map((item) => walk(schema.element, item))
          : value;
      case "d-u":
      case "union": {
        const chosen = chosenSchema(catalog, schema, value);
        return chosen === undefined ? value : walk(chosen, value);
      }
      case "any":
      case "literal":
      case "scalar":
      case "json-type":
      case "ref":
      case "sequence":
      case "stream":
        return value;
      default:
        return assertNever(schema);
    }
  };
  return holdsLinks(type.schema) ?
      { ...resource, body: walk(type.schema, resource.body) }
    : resource;
}

function holdsLinks(schema: BeadSchema): boolean {
  switch (schema.kind) {
    case "link":
      return !schema.compact;
    case "record":
      return schema.properties.some(({ type }) => holdsLinks(type));
    case "array":
    case "set":
      return holdsLinks(schema.element);
    case "union":
      return schema.options.some(holdsLinks);
    case "d-u":
      return schema.arms.some(
        ({ payload }) => payload !== undefined && holdsLinks(payload),
      );
    case "any":
    case "literal":
    case "scalar":
    case "json-type":
    case "ref":
    case "sequence":
    case "stream":
      return false;
    default:
      return assertNever(schema);
  }
}
