import type {
  BeadSchema,
  RecordSchema,
  TypeRef,
} from "../../contracts/model.ts";
import { assertNever } from "../../result.ts";
import { canonicalJson, toJson } from "../json.ts";
import { RELATIONSHIP_TAG, type ResolvedTags } from "./extension.ts";
import {
  type Instance,
  instantiate,
  parentOf,
  type Scoped,
  targetOf,
  within,
} from "./instances.ts";
import {
  bodyRecord,
  isRelationship,
  recordSchema,
  typeRefOf,
} from "./lowering.ts";
import { invalidPackage, type ValueMember } from "./namespace.ts";

// A managed relationship: a value stored in its owner, with the policy every
// occurrence of it and of its descendants obeys.

type RelationshipPolicy = Readonly<{
  unique: boolean;
  reflexive: boolean;
  acyclic: boolean;
}>;
export type Relationship = Readonly<{
  type: TypeRef;
  abstract: boolean;
  // The relationship itself, then its ancestors below the sentinel. Each is a
  // family whose own policy covers this one's occurrences.
  families: ReadonlyArray<TypeRef>;
  schema: RecordSchema;
  // How a stored link of an abstract family names its concrete relationship.
  tags?: ResolvedTags;
  source: TypeRef;
  target: TypeRef;
  policy: RelationshipPolicy;
}>;

const SOURCE = "source";
const TARGET = "target";
const DEFAULT_POLICY: RelationshipPolicy = {
  unique: false,
  reflexive: false,
  acyclic: false,
};
const POLICY_KEYS = {
  unique: "extern.bdp.unique",
  reflexive: "extern.bdp.reflexive",
  acyclic: "extern.bdp.acyclic",
} as const;
const ON_DELETE = "extern.bdp.onDelete";

function flag(instance: Instance, name: string): boolean | undefined {
  const value = instance.scoped.declaration.$metadata?.[name];
  if (value === undefined || typeof value === "boolean") return value;
  throw invalidPackage(
    instance.member.space.name,
    `${instance.name} gives ${name} a value that is not Boolean`,
  );
}

function policyOf(
  instance: Instance,
  inherited: RelationshipPolicy,
): RelationshipPolicy {
  const onDelete = instance.scoped.declaration.$metadata?.[ON_DELETE];
  if (onDelete !== undefined && onDelete !== "restrict")
    throw invalidPackage(
      instance.member.space.name,
      `${instance.name} may only restrict deletion`,
    );
  const policy = {
    unique: flag(instance, POLICY_KEYS.unique) ?? inherited.unique,
    reflexive: flag(instance, POLICY_KEYS.reflexive) ?? inherited.reflexive,
    acyclic: flag(instance, POLICY_KEYS.acyclic) ?? inherited.acyclic,
  };
  return policy;
}

const isWeaker = (
  policy: RelationshipPolicy,
  inherited: RelationshipPolicy,
): boolean =>
  (inherited.unique && !policy.unique) ||
  (inherited.acyclic && !policy.acyclic) ||
  (!inherited.reflexive && policy.reflexive);

// The bead type a relationship endpoint constrains its resource to.
function endpoint(
  input: Readonly<{ instance: Instance; name: string; property: Scoped }>,
): TypeRef {
  const { instance, name, property } = input;
  const [argument] = property.declaration.arguments ?? [];
  const target =
    argument?.type === undefined ?
      undefined
    : targetOf(within(property, argument), argument.type);
  if (target?.kind !== "instance" || target.instance.member.kind !== "type")
    throw invalidPackage(
      instance.member.space.name,
      `${instance.name}.${name} must be a ref to a bead type`,
    );
  return typeRefOf(target.instance);
}

export function installRelationship(
  member: ValueMember,
  isA: (type: TypeRef, ancestor: TypeRef) => boolean,
): Relationship | undefined {
  // A generic declaration describes no one relationship until it has arguments.
  if (member.declaration.typeParameters !== undefined) return undefined;
  const instance = instantiate(member);
  if (!isRelationship(instance)) return undefined;
  const lineage: Instance[] = [];
  for (
    let next: Instance | undefined = instance;
    next !== undefined && isRelationship(next);
    next = parentOf(next.scoped)
  )
    lineage.push(next);
  // The sentinel's defaults bind its first descendant, which may set any flag.
  const policy = lineage
    .toReversed()
    .reduce<RelationshipPolicy | undefined>((inherited, next) => {
      const own = policyOf(next, inherited ?? DEFAULT_POLICY);
      if (inherited !== undefined && isWeaker(own, inherited))
        throw invalidPackage(
          member.space.name,
          `${next.name} weakens the policy it inherits`,
        );
      return own;
    }, undefined);
  const record = bodyRecord(instance.scoped);
  const source = record.properties.get(SOURCE);
  const target = record.properties.get(TARGET);
  if (
    source?.declaration.access !== "computed" ||
    target === undefined ||
    target.declaration.optional === true ||
    target.declaration.access !== undefined
  )
    throw invalidPackage(
      member.space.name,
      `${instance.name} needs a computed source and a required stored target`,
    );
  const sourceType = endpoint({ instance, name: SOURCE, property: source });
  const targetType = endpoint({ instance, name: TARGET, property: target });
  const parent = parentOf(instance.scoped);
  const inherited =
    parent === undefined || !isRelationship(parent) ?
      undefined
    : installRelationship(parent.member, isA);
  if (
    inherited !== undefined &&
    !(isA(sourceType, inherited.source) && isA(targetType, inherited.target))
  )
    throw invalidPackage(
      member.space.name,
      `${instance.name} widens an endpoint it inherits`,
    );
  const schema = recordSchema(record);
  return {
    type: typeRefOf(instance),
    abstract: member.declaration.abstract === true,
    families: lineage.map(typeRefOf),
    schema: {
      ...schema,
      properties: schema.properties.map((property) => {
        if (property.name === SOURCE)
          return { ...property, type: { kind: "ref", to: sourceType } };
        if (property.name === TARGET)
          return { ...property, type: { kind: "ref", to: targetType } };
        return property;
      }),
    },
    source: sourceType,
    target: targetType,
    policy: policy ?? DEFAULT_POLICY,
  };
}

// What a link of this relationship holds, with the tag an abstract one needs.
export function valueSchemaOf({ schema, tags }: Relationship): RecordSchema {
  if (tags === undefined) return schema;
  return {
    ...schema,
    properties: [
      {
        name: RELATIONSHIP_TAG,
        required: true,
        type: {
          kind: "union",
          options: [...tags.keys()].map((value) => ({
            kind: "literal",
            value,
          })),
        },
      },
      ...schema.properties,
    ],
  };
}

// Binds each spelling of a tagged family to the concrete relationship it
// selects. They share one payload, so the family's schema checks every value.
export function resolveTags(
  input: Readonly<{
    family: Relationship;
    spellings: Readonly<Record<string, string>>;
    relationships: ReadonlyMap<string, Relationship>;
  }>,
): ResolvedTags {
  const { family, spellings, relationships } = input;
  const refuse = (detail: string): Error =>
    invalidPackage(family.type.type, detail);
  if (!family.abstract) throw refuse("only an abstract relationship is tagged");
  if (family.schema.properties.some(({ name }) => name === RELATIONSHIP_TAG))
    throw refuse(`a tagged relationship leaves ${RELATIONSHIP_TAG} to the tag`);
  return new Map(
    Object.entries(spellings).map(([tag, member]) => {
      const { authority } = family.type;
      const chosen = relationships.get(
        typeKey({
          type: member,
          ...(authority === undefined ? {} : { authority }),
        }),
      );
      if (
        chosen === undefined ||
        chosen.abstract ||
        !chosen.families.some((item) => typeKey(item) === typeKey(family.type))
      )
        throw refuse(`${tag} names no concrete ${family.type.type}`);
      if (
        canonicalJson(toJson(chosen.schema) ?? null) !==
        canonicalJson(toJson(family.schema) ?? null)
      )
        throw refuse(`${member} does not share the payload of its family`);
      return [tag, chosen.type] as const;
    }),
  );
}

export const typeKey = ({ authority, type }: TypeRef): string =>
  canonicalJson([authority ?? null, type]);

// Every link a schema holds, wherever it stands.
export function linksIn(
  schema: BeadSchema,
): ReadonlyArray<Extract<BeadSchema, { kind: "link" }>> {
  switch (schema.kind) {
    case "link":
      return [schema];
    case "record":
      return schema.properties.flatMap(({ type }) => linksIn(type));
    case "d-u":
      return schema.arms.flatMap(({ payload }) =>
        payload === undefined ? [] : linksIn(payload),
      );
    case "union":
      return schema.options.flatMap(linksIn);
    case "array":
    case "set":
    case "sequence":
    case "stream":
      return linksIn(schema.element);
    case "any":
    case "literal":
    case "scalar":
    case "json-type":
    case "ref":
      return [];
    default:
      return assertNever(schema);
  }
}

// A compact link stores only its target, so any other required payload of the
// relationship would be lost.
export function dropsPayload(relationship: Relationship): boolean {
  return relationship.schema.properties.some(
    ({ name, required, access }) =>
      required && access !== "computed" && name !== TARGET,
  );
}
