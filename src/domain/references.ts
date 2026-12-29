import {
  type JsonValue,
  type LiveResource,
  type Metadata,
  type Resource,
  type ResourceRef,
  resourceRefSchema,
} from "../contracts.ts";
import {
  type BeadSchema,
  type DeclaredType,
  type RecordSchema,
  typeOfMember,
} from "../contracts/model.ts";
import { assertNever } from "../result.ts";
import {
  encodePointer,
  isJsonArray,
  isJsonObject,
  memberOf,
  withMember,
} from "./json.ts";
import { isReferenceRecord } from "./packages/authorities.ts";
import type { Catalog } from "./packages/catalog.ts";
import type { InstalledType } from "./packages/descriptors.ts";
import { RELATIONSHIP_TAG } from "./packages/extension.ts";
import { type Relationship } from "./packages/relationships.ts";
import { resolved, schemaKey, typeKey } from "./packages/schemas.ts";
import { writtenAs } from "./packages/value.ts";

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
  to?: DeclaredType;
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

const relationshipOf = (
  catalog: Catalog,
  type: DeclaredType,
): Relationship | undefined => catalog.relationships.get(typeKey(type));

// The concrete relationship a stored link belongs to. One of an abstract family
// says so in its tag, and one that does not stays abstract.
function occurringAs(
  catalog: Catalog,
  type: DeclaredType,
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
  const { value, at, path } = place;
  const schema = resolved(catalog.schemas, place.schema);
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
      return found(
        value,
        at,
        schema.to === undefined ? {} : { to: typeOfMember(schema.to) },
      );
    case "link": {
      const relationship = occurringAs(
        catalog,
        typeOfMember(schema.relationship),
        value,
      );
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
      // Alternatives that admit one value hold the same references in it.
      const [written] = writtenAs(catalog.schemas, schema, value);
      return written === undefined ?
          []
        : occurrencesAt(catalog, { ...place, schema: written });
    }
    case "any":
    case "literal":
    case "scalar":
    case "json-type":
    case "rep":
    case "sequence":
    case "stream":
      return [];
    default:
      return assertNever(schema);
  }
}

// Every reference path an installed bead type declares.
export function declaredPaths(catalog: Catalog): ReadonlySet<string> {
  const walk = (
    declared: BeadSchema,
    path: ReadonlyArray<string>,
    entered: ReadonlySet<string>,
  ): ReadonlyArray<string> => {
    if (declared.kind === "type-ref") {
      const key = schemaKey(declared);
      return entered.has(key) ?
          []
        : walk(
            catalog.schemas.named(declared),
            path,
            new Set([...entered, key]),
          );
    }
    const schema = declared;
    const within = entered;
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
        const relationship = relationshipOf(
          catalog,
          typeOfMember(schema.relationship),
        );
        const key = typeKey(typeOfMember(schema.relationship));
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
      case "rep":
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

type ReferenceMap = Readonly<{
  catalog: Catalog;
  schema: BeadSchema;
  value: JsonValue;
  map: (reference: JsonValue) => JsonValue;
  // Every declared reference, or only those a property is itself made of: its
  // references, and the targets of its links.
  reach: "every" | "direct";
}>;

function mapReferences(input: ReferenceMap): JsonValue {
  const { catalog, value, map, reach } = input;
  const { schemas } = catalog;
  const { schema: declared } = input;
  if (
    declared.kind === "type-ref" &&
    isReferenceRecord(typeOfMember(declared.id))
  )
    return map(value);
  const [written] = writtenAs(schemas, declared, value);
  if (written === undefined) return value;
  const members = (
    { properties }: RecordSchema,
    names?: ReadonlyArray<string>,
  ): JsonValue =>
    properties
      .filter(({ name }) => names?.includes(name) !== false)
      .reduce<JsonValue>((held, { name, type }) => {
        const member = memberOf(held, name);
        return member === undefined || !isJsonObject(held) ?
            held
          : withMember(
              held,
              name,
              mapReferences({ ...input, schema: type, value: member }),
            );
      }, value);
  switch (written.kind) {
    case "ref":
      return map(value);
    case "link":
      return written.compact ?
          map(value)
        : members(
            schemas.link(written.relationship),
            reach === "direct" ? [TARGET] : undefined,
          );
    case "record":
      return reach === "direct" ? value : members(written);
    case "array":
    case "set":
      return isJsonArray(value) ?
          value.map((item) =>
            mapReferences({ ...input, schema: written.element, value: item }),
          )
        : value;
    case "any":
    case "literal":
    case "scalar":
    case "json-type":
    case "rep":
    case "sequence":
    case "stream":
      return value;
    default:
      return assertNever(written);
  }
}

// A value with each declared reference to this scope spelled one way, without
// its scope: absent, null and the scope's exact URL all mean the same.
export const localized = (
  catalog: Catalog,
  schema: BeadSchema,
  value: JsonValue,
): JsonValue =>
  mapReferences({
    catalog,
    schema,
    value,
    reach: "every",
    map: (reference) =>
      isJsonObject(reference) ? withoutHome(catalog, reference) : reference,
  });

// Every reference a value holds where its type declares one, a record that
// spells one out included.
export function declaredReferences(
  catalog: Catalog,
  schema: BeadSchema,
  value: JsonValue,
): ReadonlyArray<JsonValue> {
  const found: JsonValue[] = [];
  mapReferences({
    catalog,
    schema,
    value,
    reach: "every",
    map: (reference) => {
      found.push(reference);
      return reference;
    },
  });
  return found;
}

export function withoutHome<T extends Readonly<{ scope?: unknown }>>(
  { home }: Readonly<{ home?: string | undefined }>,
  reference: T,
): T | Omit<T, "scope"> {
  const { scope, ...local } = reference;
  return scope === null || (home !== undefined && scope === home) ?
      local
    : reference;
}

// A representation with each reference in the named properties replaced, where
// `replace` has something for it.
export function replaceReferences(
  input: Readonly<{
    catalog: Catalog;
    representation: Metadata;
    type: InstalledType;
    properties: ReadonlyArray<string>;
    replace: (reference: ResourceRef) => JsonValue | undefined;
  }>,
): Metadata {
  const { catalog, representation, type, properties, replace } = input;
  const map = (value: JsonValue): JsonValue => {
    const parsed = resourceRefSchema.safeParse(value);
    return parsed.success && localTarget(parsed.data) !== undefined ?
        (replace(parsed.data) ?? value)
      : value;
  };
  const body = memberOf(representation, "body");
  if (!isJsonObject(body)) return representation;
  return withMember(
    representation,
    "body",
    type.schema.properties
      .filter(({ name }) => properties.includes(name))
      .reduce<Metadata>((held, { name, type: schema }) => {
        const value = memberOf(held, name);
        return value === undefined ? held : (
            withMember(
              held,
              name,
              mapReferences({ catalog, schema, value, map, reach: "direct" }),
            )
          );
      }, body),
  );
}
