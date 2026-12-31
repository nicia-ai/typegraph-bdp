import type {
  BeadSchema,
  MemberId,
  RecordSchema,
  TypeRef,
} from "../../contracts/model.ts";
import { assertNever } from "../../result.ts";
import { canonicalJson, toJson } from "../json.ts";

// What the names in a schema stand for. A schema names each declared type it
// uses instead of repeating it, so a recursive one stays finite.

export type NamedSchema = Extract<BeadSchema, { kind: "type-ref" }>;

export type Schemas = Readonly<{
  named: (reference: NamedSchema) => BeadSchema;
  // What a stored link of a relationship holds.
  link: (relationship: MemberId) => RecordSchema;
  // The body of a resource of this type, when the type is or refines the
  // ancestor.
  body: (
    type: TypeRef,
    ancestor: MemberId | undefined,
  ) => RecordSchema | undefined;
}>;

export const schemaKey = ({
  id,
  arguments: supplied = [],
}: Pick<NamedSchema, "id" | "arguments">): string =>
  canonicalJson(toJson([id.authority, id.memberName, supplied]) ?? null);

// The schema a name finally stands for. Installation refuses a name that only
// names itself, so this ends.
export function resolved(
  schemas: Pick<Schemas, "named">,
  schema: BeadSchema,
): Exclude<BeadSchema, NamedSchema> {
  let found = schema;
  while (found.kind === "type-ref") found = schemas.named(found);
  return found;
}

// One spelling for schemas that admit the same values under different names. A
// name met again inside itself stays a name.
export function normalForm(
  schemas: Pick<Schemas, "named">,
  schema: BeadSchema,
  within: ReadonlySet<string> = new Set(),
): BeadSchema {
  const inner = (item: BeadSchema): BeadSchema =>
    normalForm(schemas, item, within);
  switch (schema.kind) {
    case "type-ref": {
      const key = schemaKey(schema);
      return within.has(key) ? schema : (
          normalForm(schemas, schemas.named(schema), new Set([...within, key]))
        );
    }
    case "record":
      return {
        ...schema,
        properties: schema.properties.map((property) => ({
          ...property,
          type: inner(property.type),
        })),
        ...(schema.additionalProperties === undefined ?
          {}
        : { additionalProperties: inner(schema.additionalProperties) }),
      };
    case "d-u":
      return {
        ...schema,
        arms: schema.arms.map(({ tag, payload }) => ({
          tag,
          ...(payload === undefined ? {} : { payload: inner(payload) }),
        })),
      };
    case "union":
      return { ...schema, options: schema.options.map(inner) };
    case "array":
    case "set":
    case "sequence":
    case "stream":
      return { ...schema, element: inner(schema.element) };
    case "tuple":
      return { ...schema, elements: schema.elements.map(inner) };
    case "rep":
      return { ...schema, body: inner(schema.body) };
    case "any":
    case "never":
    case "literal":
    case "scalar":
    case "ref":
    case "link":
      return schema;
    default:
      return assertNever(schema);
  }
}

export const sameSchema = (
  schemas: Pick<Schemas, "named">,
  left: BeadSchema,
  right: BeadSchema,
): boolean =>
  canonicalJson(toJson(normalForm(schemas, left)) ?? null) ===
  canonicalJson(toJson(normalForm(schemas, right)) ?? null);

// What a record declares of a member: its own property, or what any other holds.
export const memberSchema = (
  { properties, additionalProperties }: RecordSchema,
  name: string,
): BeadSchema | undefined =>
  properties.find((property) => property.name === name)?.type ??
  additionalProperties;

export const typeKey = ({ authority, type }: TypeRef): string =>
  canonicalJson([authority ?? null, type]);

// Every schema inside one, itself first, each declared type entered once.
export function schemasIn(
  schemas: Pick<Schemas, "named">,
  schema: BeadSchema,
  entered = new Set<string>(),
): ReadonlyArray<BeadSchema> {
  const inner = (item: BeadSchema | undefined): ReadonlyArray<BeadSchema> =>
    item === undefined ? [] : schemasIn(schemas, item, entered);
  switch (schema.kind) {
    case "type-ref": {
      const key = schemaKey(schema);
      if (entered.has(key)) return [];
      entered.add(key);
      return inner(schemas.named(schema));
    }
    case "record":
      return [
        schema,
        ...schema.properties.flatMap(({ type }) => inner(type)),
        ...inner(schema.additionalProperties),
      ];
    case "d-u":
      return [schema, ...schema.arms.flatMap(({ payload }) => inner(payload))];
    case "union":
      return [schema, ...schema.options.flatMap(inner)];
    case "array":
    case "set":
    case "sequence":
    case "stream":
      return [schema, ...inner(schema.element)];
    case "tuple":
      return [schema, ...schema.elements.flatMap(inner)];
    case "any":
    case "never":
    case "literal":
    case "scalar":
    case "rep":
    case "ref":
    case "link":
      return [schema];
    default:
      return assertNever(schema);
  }
}
