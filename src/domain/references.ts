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
import {
  memberSchema,
  resolved,
  schemaKey,
  typeKey,
} from "./packages/schemas.ts";
import { elementSchema, writtenAs } from "./packages/value.ts";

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

// Each member a value holds beyond the ones its record names, with its schema.
function extraMembers(
  { properties, additionalProperties }: RecordSchema,
  value: JsonValue,
): ReadonlyArray<readonly [string, JsonValue, BeadSchema]> {
  if (additionalProperties === undefined || !isJsonObject(value)) return [];
  const named = new Set(properties.map(({ name }) => name));
  return Object.entries(value).flatMap(([name, member]) =>
    named.has(name) ? [] : [[name, member, additionalProperties] as const],
  );
}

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
  // An item or an extra member has no declared name of its own.
  const inside = (
    key: string,
    item: JsonValue,
    declared: BeadSchema,
  ): ReadonlyArray<Occurrence> =>
    occurrencesAt(catalog, {
      schema: declared,
      value: item,
      at: [...at, key],
      path,
    });
  const extras = (record: RecordSchema): ReadonlyArray<Occurrence> =>
    extraMembers(record, value).flatMap(([name, member, declared]) =>
      inside(name, member, declared),
    );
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
            ...extras(relationship.schema),
          ];
    }
    case "record":
      return [...members(schema), ...extras(schema)];
    case "array":
    case "set":
    case "tuple":
      return isJsonArray(value) ?
          value.flatMap((item, index) => {
            const element = elementSchema(schema, index);
            return element === undefined ?
                []
              : inside(String(index), item, element);
          })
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
    case "never":
    case "literal":
    case "scalar":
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
    const extras = (
      { additionalProperties }: RecordSchema,
      inside: ReadonlySet<string>,
    ): ReadonlyArray<string> =>
      additionalProperties === undefined ?
        []
      : walk(additionalProperties, path, inside);
    switch (schema.kind) {
      case "ref":
        return [path.join("/")];
      case "link": {
        const relationship = relationshipOf(
          catalog,
          typeOfMember(schema.relationship),
        );
        const key = typeKey(typeOfMember(schema.relationship));
        const inner = new Set([...within, key]);
        return relationship === undefined || schema.compact || within.has(key) ?
            [path.join("/")]
          : [
              path.join("/"),
              ...members(relationship.schema, inner),
              ...extras(relationship.schema, inner),
            ];
      }
      case "record":
        return [...members(schema, within), ...extras(schema, within)];
      case "tuple":
        return schema.elements.flatMap((element) =>
          walk(element, path, within),
        );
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
      case "never":
      case "literal":
      case "scalar":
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
    record: RecordSchema,
    names?: ReadonlyArray<string>,
  ): JsonValue =>
    isJsonObject(value) ?
      Object.fromEntries(
        Object.entries(value).map(([name, member]) => {
          const type =
            names?.includes(name) === false ?
              undefined
            : memberSchema(record, name);
          return [
            name,
            type === undefined ? member : (
              mapReferences({ ...input, schema: type, value: member })
            ),
          ];
        }),
      )
    : value;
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
    case "tuple":
      return isJsonArray(value) ?
          value.map((item, index) => {
            const element = elementSchema(written, index);
            return element === undefined ? item : (
                mapReferences({ ...input, schema: element, value: item })
              );
          })
        : value;
    case "any":
    case "never":
    case "literal":
    case "scalar":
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
