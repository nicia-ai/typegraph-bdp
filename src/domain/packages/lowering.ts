import type { JsonValue } from "../../contracts.ts";
import {
  type BeadSchema,
  type DeclaredType,
  memberIdOf,
  type PropertySchema,
  type RecordSchema,
  type ScalarConstraints,
  type ScalarSchema,
  TUPLE_MINIMUM,
} from "../../contracts/model.ts";
import { assertNever, requireDefined } from "../../result.ts";
import { canonicalJson } from "../json.ts";
import { describedBy } from "./annotations.ts";
import { CORE, coreMember, MODEL, modelMember } from "./authorities.ts";
import {
  ARRAY_FACETS,
  type Declaration,
  SCALAR_FACETS,
} from "./distribution.ts";
import {
  type BuiltIn,
  dereference,
  type EffectiveRecord,
  effectiveRecord,
  type Instance,
  instantiate,
  parentOf,
  type Scoped,
  targetOf,
  within,
} from "./instances.ts";
import { intersected } from "./intersection.ts";
import { invalidPackage, valueMember } from "./namespace.ts";
import {
  type NamedSchema,
  resolved,
  schemaKey,
  type Schemas,
} from "./schemas.ts";

// Lowers a declaration to the schema an installed descriptor carries. A named
// type stays a name, and what it stands for joins the installation's schemas.

export const RELATIONSHIP_BINDING = "extern.bdp.relationship";

export function typeRefOf(instance: Instance): DeclaredType {
  const { space, path } = instance.member;
  return { authority: space.authority, type: path };
}

const memberOf = (instance: Instance, path: string): boolean =>
  instance.member.space.authority === MODEL && instance.member.path === path;
const coreMemberOf = (instance: Instance, path: string): boolean =>
  instance.member.space.authority === CORE && instance.member.path === path;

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

export function lower(source: Scoped): BeadSchema {
  const scoped = dereference(source);
  const { declaration, space } = scoped;
  if (declaration.const !== undefined)
    return { kind: "literal", value: declaration.const };
  if (declaration.anyOf !== undefined) {
    if (declaration.anyOf.length === 0)
      throw invalidPackage(space.name, "a union has no options");
    return {
      kind: "union",
      options: declaration.anyOf.map((option) =>
        lowerProperty(within(scoped, option)),
      ),
    };
  }
  if (declaration.arms !== undefined) return lowerArms(scoped);
  const { type } = declaration;
  if (type === undefined) return recordSchema(effectiveRecord(scoped));
  const target = targetOf(scoped, type);
  if (
    declaration.elements !== undefined &&
    !(target.kind === "built-in" && target.name === "tuple")
  )
    throw invalidPackage(space.name, `${type} is no tuple to have elements`);
  return target.kind === "built-in" ?
      lowerBuiltIn(scoped, target.name)
    : lowerNamed(scoped, target.instance);
}

// The schema a type argument stands for. A bead type is legal here, where it
// says what a reference or a representation is of.
function lowerArgument(source: Scoped): BeadSchema {
  const scoped = dereference(source);
  const { type } = scoped.declaration;
  const target = type === undefined ? undefined : targetOf(scoped, type);
  return target?.kind === "instance" && target.instance.member.kind === "type" ?
      named(target.instance, () =>
        recordSchema(effectiveRecord(target.instance.scoped)),
      )
    : lower(scoped);
}

const argumentsOf = ({ member, scoped }: Instance): ReadonlyArray<Scoped> =>
  Object.keys(member.declaration.typeParameters ?? {}).flatMap((parameter) => {
    const bound = scoped.bindings.get(parameter);
    return bound === undefined ? [] : [bound];
  });

const ANYTHING: RecordSchema = {
  kind: "record",
  properties: [],
  additionalProperties: { kind: "any" },
};

// The names lowered so far. What a link holds is not known until every
// relationship is installed, so until then one may hold anything.
const schemasOf = ({ space }: Scoped): Pick<Schemas, "named" | "link"> => ({
  link: () => ANYTHING,
  named: (reference) =>
    requireDefined(
      space.schemas.get(schemaKey(reference)),
      reference.id.memberName,
    ),
});

// Refers to a declared type by name and records what the name stands for. The
// name is known before its own schema is lowered, which ends a recursive one.
function named(instance: Instance, schema: () => BeadSchema): NamedSchema {
  const supplied = argumentsOf(instance).map(lowerArgument);
  const reference: NamedSchema = {
    kind: "type-ref",
    id: memberIdOf(typeRefOf(instance)),
    ...(supplied.length === 0 ? {} : { arguments: supplied }),
  };
  const { schemas } = instance.member.space;
  const key = schemaKey(reference);
  if (!schemas.has(key)) {
    schemas.set(key, { kind: "any" });
    schemas.set(key, schema());
  }
  return reference;
}

function lowerNamed(scoped: Scoped, instance: Instance): BeadSchema {
  if (memberOf(instance, modelMember.resourceRef)) return { kind: "ref" };
  if (coreMemberOf(instance, coreMember.ref))
    return lowerReference(scoped, instance);
  if (scoped.declaration.enforce !== undefined)
    throw invalidPackage(
      scoped.space.name,
      "only an ordinary reference can enforce its type",
    );
  if (coreMemberOf(instance, coreMember.rep)) {
    const [body] = argumentsOf(instance);
    return {
      kind: "rep",
      body: body === undefined ? { kind: "any" } : lowerArgument(body),
    };
  }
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
      relationship: memberIdOf(typeRefOf(instance)),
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
  const reference = named(instance, () => lower(instance.scoped));
  // A name has nowhere to hold a constraint added where it is used.
  return isConstrained(scoped.declaration) ?
      constrain(scoped, resolved(schemasOf(scoped), reference))
    : reference;
}

function lowerReference(scoped: Scoped, instance: Instance): BeadSchema {
  if (scoped.declaration.enforce !== true) return { kind: "ref" };
  const [argument] = argumentsOf(instance);
  const { type } = argument?.declaration ?? {};
  const target =
    argument === undefined || type === undefined ?
      undefined
    : targetOf(argument, type);
  if (target?.kind !== "instance" || target.instance.member.kind !== "type")
    throw invalidPackage(
      scoped.space.name,
      "an enforced reference must name a bead type",
    );
  return { kind: "ref", to: memberIdOf(typeRefOf(target.instance)) };
}

function lowerArms(scoped: Scoped): BeadSchema {
  const arms = Object.entries(scoped.declaration.arms ?? {});
  if (arms.length === 0)
    throw invalidPackage(scoped.space.name, "a tagged union has no arms");
  return {
    kind: "d-u",
    arms: arms.map(([tag, arm]) => {
      const payload = lower(within(scoped, arm));
      const record = resolved(schemasOf(scoped), payload);
      if (
        record.kind !== "record" ||
        record.properties.some(({ name }) => name === "kind")
      )
        throw invalidPackage(
          scoped.space.name,
          `arm ${tag} must be a record that leaves kind to the tag`,
        );
      return { tag, payload };
    }),
  };
}

export function recordSchema(record: EffectiveRecord): RecordSchema {
  const properties = [...record.properties].map(
    ([name, property]): PropertySchema => {
      const { access, optional, default: fallback } = property.declaration;
      return {
        name,
        type: lowerNarrowed(property, record.narrowed.get(name)),
        required: optional !== true,
        ...(fallback === undefined ? {} : { default: fallback }),
        ...(access === undefined ? {} : { access }),
        ...describedBy(property.declaration),
      };
    },
  );
  const additional =
    record.additional === undefined ?
      undefined
    : lowerProperty(record.additional);
  const { title, body, show, list } = record.presentation;
  return {
    kind: "record",
    properties,
    ...(additional === undefined || additional.kind === "never" ?
      {}
    : { additionalProperties: additional }),
    ...(title === undefined ? {} : { title }),
    ...(body === undefined ? {} : { body }),
    ...(show === undefined ? {} : { show }),
    ...(list === undefined ? {} : { list }),
  };
}

// A property that replaces an inherited one is held to both. Where no value
// satisfies the two, the property can only be absent. A record that fixes just
// the tag of an inherited union selects that arm of it.
function lowerNarrowed(
  scoped: Scoped,
  inherited: ReadonlyArray<Scoped> = [],
): BeadSchema {
  const schemas = schemasOf(scoped);
  const [farthest, ...nearer] = [...inherited, scoped].map(lowerProperty);
  return nearer.reduce(
    (parent, schema) => intersected(schemas, resolved(schemas, parent), schema),
    requireDefined(farthest, "A property is declared"),
  );
}

// A stored reference annotated with a relationship holds compact links, as the
// whole of a property or as one alternative of it.
function lowerProperty(scoped: Scoped): BeadSchema {
  const schema = lower(scoped);
  const binding = scoped.declaration.$metadata?.[RELATIONSHIP_BINDING];
  if (binding === undefined) return schema;
  const family =
    typeof binding === "string" ?
      instantiate(valueMember(scoped, binding))
    : undefined;
  if (
    family === undefined ||
    !isRelationship(family) ||
    family.scoped.declaration.abstract === true
  )
    throw invalidPackage(
      scoped.space.name,
      `${canonicalJson(binding)} names no concrete relationship`,
    );
  const link: BeadSchema = {
    kind: "link",
    relationship: memberIdOf(typeRefOf(family)),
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

// A collection names its element in `items`, or as its one type argument when
// it is written as an application such as `set<T>`.
export function elementOf(scoped: Scoped): Declaration {
  const {
    items,
    arguments: supplied = [],
    type = "array",
  } = scoped.declaration;
  const [argument, ...rest] = supplied;
  if (items !== undefined && argument !== undefined)
    throw invalidPackage(
      scoped.space.name,
      `${type} names its element twice, in items and as an argument`,
    );
  if (rest.length > 0)
    throw invalidPackage(scoped.space.name, `${type} takes one type argument`);
  const element = items ?? argument;
  if (element === undefined)
    throw invalidPackage(scoped.space.name, `${type} needs items`);
  return element;
}

// The schema of each position of a tuple.
export function elementsOf({
  declaration,
  space,
}: Scoped): ReadonlyArray<Declaration> {
  const { elements = [] } = declaration;
  if (elements.length < TUPLE_MINIMUM)
    throw invalidPackage(
      space.name,
      `a tuple declares at least ${TUPLE_MINIMUM} elements`,
    );
  return elements;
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
    case "never":
      return { kind: name };
    case "null":
      return { kind: "literal", value: null };
    case "ref":
      return { kind: "ref" };
    case "array":
      return constrain(scoped, { kind: "array", element: element() });
    case "tuple":
      return constrain(scoped, {
        kind: "tuple",
        elements: elementsOf(scoped).map((position) =>
          lowerProperty(within(scoped, position)),
        ),
      });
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
function storedKeys(
  scoped: Scoped,
  element: BeadSchema,
): ReadonlyArray<string> {
  const member = resolved(schemasOf(scoped), element);
  if (member.kind === "record")
    return member.properties
      .filter(({ required, access }) => required && access !== "computed")
      .map(({ name }) => name);
  if (member.kind !== "link" || member.compact) return [];
  const { type } = dereference(scoped).declaration;
  const target =
    type === undefined ? undefined : targetOf(dereference(scoped), type);
  if (target?.kind !== "instance") return [];
  return [...effectiveRecord(target.instance.scoped).properties]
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
const isConstrained = (declaration: Declaration): boolean =>
  [...SCALAR_FACETS, ...ARRAY_FACETS].some(
    (name) => declaration[name] !== undefined,
  );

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
