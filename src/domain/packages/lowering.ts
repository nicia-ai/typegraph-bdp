import type { JsonValue } from "../../contracts.ts";
import type {
  BeadSchema,
  PropertySchema,
  RecordSchema,
  ScalarConstraints,
  ScalarSchema,
  TypeRef,
} from "../../contracts/model.ts";
import { assertNever } from "../../result.ts";
import { canonicalJson, toJson } from "../json.ts";
import { describedBy } from "./annotations.ts";
import { MODEL, modelMember } from "./authorities.ts";
import {
  ARRAY_FACETS,
  type Declaration,
  SCALAR_FACETS,
} from "./distribution.ts";
import {
  type BuiltIn,
  concreteTypesOf,
  dereference,
  type EffectiveRecord,
  effectiveRecord,
  type Instance,
  instantiate,
  parentOf,
  representedType,
  type Scoped,
  targetOf,
  within,
} from "./instances.ts";
import { elementOf, standaloneSchema } from "./json-schema.ts";
import { invalidPackage, valueMember } from "./namespace.ts";

// Lowers a declaration to the schema an installed descriptor carries. Aliases
// and type arguments expand away. A recursive type, and a record whose extra
// members are typed, have no native arm and become the smallest `json-type`.

const RELATIONSHIP_BINDING = "extern.bdp.relationship";

export function typeRefOf(instance: Instance): TypeRef {
  const { space, path } = instance.member;
  return { authority: space.authority, type: path };
}

const memberOf = (instance: Instance, path: string): boolean =>
  instance.member.space.authority === MODEL && instance.member.path === path;

// Whether a value schema descends from the sentinel, not counting the sentinel.
export function isRelationship(instance: Instance): boolean {
  for (
    let parent = parentOf(instance.scoped);
    parent !== undefined;
    parent = parentOf(parent.scoped)
  )
    if (memberOf(parent, modelMember.relationship)) return true;
  return false;
}

const recursion = new WeakMap<Declaration, Map<string, boolean>>();

// Whether a named type contains itself. Instances of one generic differ.
function isRecursive(instance: Instance): boolean {
  const known =
    recursion.get(instance.scoped.declaration) ?? new Map<string, boolean>();
  recursion.set(instance.scoped.declaration, known);
  const cached = known.get(instance.name);
  if (cached !== undefined) return cached;
  const seen = new Set<string>();
  const reaches = (scoped: Scoped): boolean =>
    childrenOf(scoped).some((child) => {
      if (child.kind === "inline") return reaches(child.scoped);
      const { name, scoped: next } = child.instance;
      if (name === instance.name) return true;
      if (seen.has(name)) return false;
      seen.add(name);
      return reaches(next);
    });
  const found = reaches(instance.scoped);
  known.set(instance.name, found);
  return found;
}

// Whether a named type reaches itself through aliases and union options alone,
// which consume nothing of a value, so checking one would never end.
function aliasesItself(instance: Instance): boolean {
  const seen = new Set<string>();
  const reaches = (source: Scoped): boolean => {
    const scoped = dereference(source);
    const { anyOf, type } = scoped.declaration;
    const target = type === undefined ? undefined : targetOf(scoped, type);
    const next = target?.kind === "instance" ? target.instance : undefined;
    if (next?.name === instance.name) return true;
    if (next !== undefined && !seen.has(next.name)) {
      seen.add(next.name);
      if (reaches(next.scoped)) return true;
    }
    return (anyOf ?? []).some((option) => reaches(within(scoped, option)));
  };
  return reaches(instance.scoped);
}

const COLLECTIONS: ReadonlySet<BuiltIn> = new Set([
  "array",
  "set",
  "sequence",
  "stream",
]);

type Child =
  | Readonly<{ kind: "inline"; scoped: Scoped }>
  | Readonly<{ kind: "named"; instance: Instance }>;

function childrenOf(source: Scoped): ReadonlyArray<Child> {
  const scoped = dereference(source);
  const { declaration } = scoped;
  const { type } = declaration;
  const target = type === undefined ? undefined : targetOf(scoped, type);
  // A reference names a resource and embeds nothing of its type.
  if (target?.kind === "built-in" && target.name === "ref") return [];
  const element =
    target?.kind === "built-in" && COLLECTIONS.has(target.name) ?
      [elementOf(scoped)]
    : [];
  const inline = [
    ...(declaration.anyOf ?? []),
    ...Object.values(declaration.arms ?? {}),
    ...Object.values(declaration.properties ?? {}),
    ...element,
    ...(declaration.additionalProperties === undefined ?
      []
    : [declaration.additionalProperties]),
  ].map((item): Child => ({ kind: "inline", scoped: within(scoped, item) }));
  const parent = parentOf(scoped);
  return [
    ...inline,
    ...(parent === undefined ?
      []
    : [{ kind: "named", instance: parent } as const]),
    ...(target?.kind === "instance" ?
      [{ kind: "named", instance: target.instance } as const]
    : []),
  ];
}

const opaque = (scoped: Scoped): BeadSchema => ({
  kind: "json-type",
  jsonSchema: {
    kind: "inline",
    text: JSON.stringify(standaloneSchema(scoped)),
  },
});

export function lower(source: Scoped): BeadSchema {
  const scoped = dereference(source);
  const represented = representedType(source);
  if (represented !== undefined) return lowerRepresented(represented);
  const { declaration, space } = scoped;
  if (declaration.const !== undefined)
    return { kind: "literal", value: declaration.const };
  if (declaration.anyOf !== undefined) {
    if (declaration.anyOf.length === 0)
      throw invalidPackage(space.name, "a union has no options");
    return {
      kind: "union",
      options: declaration.anyOf.map((option) => lower(within(scoped, option))),
    };
  }
  if (declaration.arms !== undefined) return lowerArms(scoped);
  const { type } = declaration;
  if (type === undefined) return lowerRecord(scoped);
  const target = targetOf(scoped, type);
  return target.kind === "built-in" ?
      lowerBuiltIn(scoped, target.name)
    : lowerNamed(scoped, target.instance);
}

function lowerNamed(scoped: Scoped, instance: Instance): BeadSchema {
  if (memberOf(instance, modelMember.resourceRef)) return { kind: "ref" };
  if (memberOf(instance, modelMember.relationship))
    throw invalidPackage(
      scoped.space.name,
      "Relationship itself cannot be instantiated",
    );
  // An abstract family types the link; a stored value must still name a
  // concrete descendant, which the write path checks.
  if (isRelationship(instance))
    return {
      kind: "link",
      relationship: typeRefOf(instance),
      compact: false,
    };
  if (instance.member.kind === "type")
    throw invalidPackage(
      scoped.space.name,
      `${instance.name} is a bead type; hold a ref to it instead`,
    );
  if (aliasesItself(instance))
    throw invalidPackage(
      scoped.space.name,
      `${instance.name} names itself without containing anything`,
    );
  if (isRecursive(instance))
    return opaque({
      ...scoped,
      declaration: withoutPlacement(scoped.declaration),
    });
  const named = lower(instance.scoped);
  return constrain(scoped, named);
}

// The body of a representation is that of one concrete type. Types that read
// alike share an option, and a type nothing concrete refines reads as anything.
function lowerRepresented(instance: Instance): BeadSchema {
  const bodies = concreteTypesOf(instance).map(({ scoped }): RecordSchema => {
    const { properties, open } = recordSchema(bodyRecord(scoped));
    return {
      kind: "record",
      properties: properties.map(({ name, type, required, access }) => ({
        name,
        type,
        required: required && access !== "computed",
        ...(access === undefined ? {} : { access }),
      })),
      open,
    };
  });
  const options = distinct(bodies);
  const [only] = options;
  if (only === undefined) return { kind: "record", properties: [], open: true };
  return options.length === 1 ? only : { kind: "union", options };
}

const distinct = (
  bodies: ReadonlyArray<RecordSchema>,
): ReadonlyArray<RecordSchema> => [
  ...new Map(
    bodies.map((body) => [canonicalJson(toJson(body) ?? null), body] as const),
  ).values(),
];

// What a declaration says about a value, without its place in a record.
function withoutPlacement(declaration: Declaration): Declaration {
  const {
    optional: _optional,
    default: _default,
    access: _access,
    about: _about,
    $metadata: _metadata,
    ...value
  } = declaration;
  return value;
}

function lowerArms(scoped: Scoped): BeadSchema {
  const arms = Object.entries(scoped.declaration.arms ?? {});
  if (arms.length === 0)
    throw invalidPackage(scoped.space.name, "a tagged union has no arms");
  return {
    kind: "d-u",
    arms: arms.map(([tag, arm]) => {
      const payload = lower(within(scoped, arm));
      if (
        payload.kind !== "record" ||
        payload.properties.some(({ name }) => name === "kind")
      )
        throw invalidPackage(
          scoped.space.name,
          `arm ${tag} must be a record that leaves kind to the tag`,
        );
      return { tag, payload };
    }),
  };
}

function lowerRecord(scoped: Scoped): BeadSchema {
  const record = effectiveRecord(scoped);
  return record.additional === undefined || isAny(record.additional) ?
      recordSchema(record)
    : opaque(scoped);
}

const isAny = (scoped: Scoped): boolean => lower(scoped).kind === "any";

// A bead body is a record schema, which admits extra members of any type or
// none, so a body that types its extra members has no faithful reflection.
export function bodyRecord(scoped: Scoped): EffectiveRecord {
  const record = effectiveRecord(scoped);
  if (record.additional !== undefined && !isAny(record.additional))
    throw invalidPackage(
      scoped.space.name,
      "a bead body admits additional members of any type or none; hold typed extras in a property",
    );
  return record;
}

export function recordSchema(record: EffectiveRecord): RecordSchema {
  const properties = [...record.properties].map(
    ([name, property]): PropertySchema => {
      const { access, optional } = property.declaration;
      return {
        name,
        type: lowerProperty(property),
        required: optional !== true,
        ...(access === undefined ? {} : { access }),
        ...describedBy(property.declaration),
      };
    },
  );
  const { title, body, show, list } = record.presentation;
  return {
    kind: "record",
    properties,
    open: record.additional !== undefined,
    ...(title === undefined ? {} : { title }),
    ...(body === undefined ? {} : { body }),
    ...(show === undefined ? {} : { show }),
    ...(list === undefined ? {} : { list }),
  };
}

// A stored reference annotated with a relationship holds compact links.
function lowerProperty(scoped: Scoped): BeadSchema {
  const schema = lower(scoped);
  const named = scoped.declaration.$metadata?.[RELATIONSHIP_BINDING];
  if (named === undefined) return schema;
  const family =
    typeof named === "string" ?
      instantiate(valueMember(scoped, named))
    : undefined;
  if (
    family === undefined ||
    !isRelationship(family) ||
    family.scoped.declaration.abstract === true
  )
    throw invalidPackage(
      scoped.space.name,
      `${canonicalJson(named)} names no concrete relationship`,
    );
  const link: BeadSchema = {
    kind: "link",
    relationship: typeRefOf(family),
    compact: true,
  };
  if (schema.kind === "ref") return link;
  if (
    (schema.kind === "set" || schema.kind === "array") &&
    schema.element.kind === "ref"
  )
    return { ...schema, element: link };
  throw invalidPackage(
    scoped.space.name,
    "a compact relationship binds a reference or a collection of them",
  );
}

function lowerBuiltIn(scoped: Scoped, name: BuiltIn): BeadSchema {
  const element = (): BeadSchema => lower(within(scoped, elementOf(scoped)));
  switch (name) {
    case "string":
    case "number":
    case "integer":
    case "bool":
    case "bytes":
      return constrain(scoped, { kind: "scalar", of: name });
    case "any":
      return { kind: "any" };
    case "null":
      return { kind: "literal", value: null };
    case "ref":
      return { kind: "ref" };
    case "array":
      return constrain(scoped, { kind: "array", element: element() });
    case "sequence":
    case "stream":
      return { kind: name, element: element() };
    case "set": {
      const { on } = scoped.declaration;
      const member = element();
      if (on === undefined) return { kind: "set", element: member };
      const keys = new Set(
        storedKeys(within(scoped, elementOf(scoped)), member),
      );
      const stray = on.find((key) => !keys.has(key));
      if (stray !== undefined)
        throw invalidPackage(
          scoped.space.name,
          `a set is keyed on ${stray}, which is not a required property of its element`,
        );
      return { kind: "set", element: member, on };
    }
    default:
      return assertNever(name);
  }
}

// The required stored members of a set element, which may key the set. A
// record link keys on its relationship's members.
function storedKeys(scoped: Scoped, member: BeadSchema): ReadonlyArray<string> {
  if (member.kind === "record")
    return member.properties
      .filter(({ required, access }) => required && access !== "computed")
      .map(({ name }) => name);
  if (member.kind !== "link" || member.compact) return [];
  const { type } = dereference(scoped).declaration;
  const target =
    type === undefined ? undefined : targetOf(dereference(scoped), type);
  if (target?.kind !== "instance") return [];
  return [...bodyRecord(target.instance.scoped).properties]
    .filter(
      ([, property]) =>
        property.declaration.optional !== true &&
        property.declaration.access !== "computed",
    )
    .map(([name]) => name);
}

const NUMERIC_FACETS: ReadonlySet<string> = new Set([
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
]);

// Adds a declaration's own facets to the schema it names. Both apply, so a
// facet set twice keeps the tighter value, and two that do not combine are
// refused rather than one dropped.
function constrain(scoped: Scoped, schema: BeadSchema): BeadSchema {
  const { declaration, space } = scoped;
  const scalar = SCALAR_FACETS.filter(
    (name) => declaration[name] !== undefined,
  );
  const array = ARRAY_FACETS.filter((name) => declaration[name] !== undefined);
  if (scalar.length === 0 && array.length === 0) return schema;
  if (schema.kind === "array" && scalar.length === 0) {
    const constraints = { ...schema.constraints };
    const { minItems, maxItems, uniqueItems } = declaration;
    if (minItems !== undefined)
      constraints.minItems = Math.max(minItems, constraints.minItems ?? 0);
    if (maxItems !== undefined)
      constraints.maxItems = Math.min(
        maxItems,
        constraints.maxItems ?? maxItems,
      );
    if (uniqueItems !== undefined)
      constraints.uniqueItems = uniqueItems || constraints.uniqueItems === true;
    if ((constraints.minItems ?? 0) > (constraints.maxItems ?? Infinity))
      throw invalidPackage(space.name, "an array bound is inverted");
    return { ...schema, constraints };
  }
  if (schema.kind !== "scalar" || array.length > 0)
    throw invalidPackage(
      space.name,
      `${[...scalar, ...array].join(", ")} do not apply to a ${schema.kind}`,
    );
  return scalar.reduce(
    (narrowed, name) => tighten({ scoped, schema: narrowed, name }),
    schema,
  );
}

function tighten(
  input: Readonly<{
    scoped: Scoped;
    schema: ScalarSchema;
    name: (typeof SCALAR_FACETS)[number];
  }>,
): ScalarSchema {
  const { scoped, schema, name } = input;
  const { declaration, space } = scoped;
  const numeric = schema.of === "number" || schema.of === "integer";
  if (schema.of === "bool" || NUMERIC_FACETS.has(name) !== numeric)
    throw invalidPackage(space.name, `${name} does not apply to ${schema.of}`);
  const { constraints = {} } = schema;
  const value = declaration[name];
  const prior = constraints[name];
  const combined = { ...constraints, [name]: combine(name, prior, value) };
  if (combined[name] === undefined)
    throw invalidPackage(space.name, `two values of ${name} do not combine`);
  if (isInverted(combined))
    throw invalidPackage(space.name, "a scalar bound is inverted");
  // Model's integer is a number in multiples of one.
  const isWhole = name === "multipleOf" && declaration.multipleOf === 1;
  return {
    ...schema,
    of: isWhole ? "integer" : schema.of,
    constraints: combined,
  };
}

function combine(
  name: (typeof SCALAR_FACETS)[number],
  prior: JsonValue | undefined,
  value: JsonValue | undefined,
): JsonValue | undefined {
  if (prior === undefined || prior === value) return value;
  if (typeof prior !== "number" || typeof value !== "number") return undefined;
  if (name === "multipleOf") return undefined;
  return (
      name === "minimum" || name === "exclusiveMinimum" || name === "minLength"
    ) ?
      Math.max(prior, value)
    : Math.min(prior, value);
}

function isInverted(constraints: ScalarConstraints): boolean {
  const { minimum, maximum, exclusiveMinimum, exclusiveMaximum } = constraints;
  const { minLength = 0, maxLength = Infinity } = constraints;
  const low = Math.max(minimum ?? -Infinity, exclusiveMinimum ?? -Infinity);
  const high = Math.min(maximum ?? Infinity, exclusiveMaximum ?? Infinity);
  return low > high || minLength > maxLength;
}

// The creation defaults a record declares for its direct properties.
export function defaultsOf(
  record: EffectiveRecord,
): ReadonlyMap<string, JsonValue> {
  return new Map(
    [...record.properties].flatMap(([name, { declaration }]) =>
      declaration.default === undefined ?
        []
      : [[name, declaration.default] as const],
    ),
  );
}
