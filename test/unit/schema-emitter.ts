import type { JsonValue, Metadata } from "../../src/contracts.ts";
import { canonicalJson } from "../../src/domain/json.ts";
import {
  CORE,
  MODEL,
  modelMember,
} from "../../src/domain/packages/authorities.ts";
import {
  ARRAY_FACETS,
  type Declaration,
  SCALAR_FACETS,
} from "../../src/domain/packages/distribution.ts";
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
} from "../../src/domain/packages/instances.ts";
import {
  elementOf,
  elementsOf,
  recordSchema,
} from "../../src/domain/packages/lowering.ts";
import { assertNever } from "../../src/result.ts";

// Projects declarations as JSON Schema 2020-12. A named declaration becomes a
// definition, so a recursive type stays finite.

type Members = Record<string, JsonValue>;

export type SchemaEmitter = Readonly<{
  schemaOf: (scoped: Scoped) => Metadata;
  // The named definitions every emitted schema refers to, transitively.
  definitions: () => Metadata;
}>;

const REFERENCE: Metadata = {
  type: "object",
  properties: {
    scope: { type: ["string", "null"] },
    id: { type: "string" },
    rev: { type: "string" },
  },
  additionalProperties: false,
  required: ["id"],
};

export function createSchemaEmitter(): SchemaEmitter {
  const definitions = new Map<string, Metadata>();
  const pending: Readonly<{ name: string; emit: () => Metadata }>[] = [];
  const refer = (instance: Instance, form: Form = "stored"): Metadata => {
    const name =
      form === "stored" ? instance.name : `${instance.name}${READ_SUFFIX}`;
    if (!definitions.has(name)) {
      definitions.set(name, {});
      pending.push({
        name,
        emit: () =>
          form === "stored" ?
            emit(instance.scoped, refer)
          : emitRepresented(instance, refer),
      });
    }
    return { $ref: `#/$defs/${name}` };
  };
  const settle = (): void => {
    for (let next = pending.shift(); next !== undefined; next = pending.shift())
      definitions.set(next.name, next.emit());
  };
  return {
    schemaOf: (scoped) => emit(scoped, refer),
    definitions: () => {
      settle();
      return Object.fromEntries(definitions);
    },
  };
}

// A bead type has two forms: its stored state, and the state a read serves,
// which adds the computed properties.
type Form = "stored" | "read";
const READ_SUFFIX = "__read";

type Refer = (instance: Instance, form?: Form) => Metadata;

function emitRepresented(instance: Instance, refer: Refer): Metadata {
  const bodies = concreteTypesOf(instance).map(({ scoped }) =>
    emitRecord(effectiveRecord(scoped), refer, { form: "read" }),
  );
  if (bodies.length === 0)
    return { type: "object", properties: {}, additionalProperties: {} };
  return {
    anyOf: [
      ...new Map(
        bodies.map((body) => [canonicalJson(body), body] as const),
      ).values(),
    ],
  };
}

function emit(source: Scoped, refer: Refer): Metadata {
  const scoped = dereference(source);
  const represented = representedType(source);
  if (represented !== undefined) return refer(represented, "read");
  const { declaration } = scoped;
  if (declaration.const !== undefined) return { const: declaration.const };
  if (declaration.anyOf !== undefined)
    return {
      anyOf: declaration.anyOf.map((option) =>
        emit(within(scoped, option), refer),
      ),
    };
  if (declaration.arms !== undefined)
    return {
      oneOf: Object.entries(declaration.arms).map(([tag, arm]) =>
        emitRecord(effectiveRecord(within(scoped, arm)), refer, { tag }),
      ),
    };
  const { type } = declaration;
  if (type === undefined) return emitRecord(effectiveRecord(scoped), refer);
  const target = targetOf(scoped, type);
  const facets = facetsOf(declaration);
  return target.kind === "instance" ?
      { ...refer(target.instance), ...facets }
    : { ...emitBuiltIn({ scoped, name: target.name, refer }), ...facets };
}

function facetsOf(declaration: Declaration): Metadata {
  const facets: Members = {};
  for (const name of [...SCALAR_FACETS, ...ARRAY_FACETS]) {
    const value = declaration[name];
    if (value !== undefined) facets[name] = value;
  }
  return facets;
}

function emitBuiltIn(
  input: Readonly<{ scoped: Scoped; name: BuiltIn; refer: Refer }>,
): Metadata {
  const { scoped, name, refer } = input;
  const element = (): Metadata =>
    emit(within(scoped, elementOf(scoped)), refer);
  switch (name) {
    case "string":
    case "integer":
    case "null":
      return { type: name };
    case "number":
      return {
        type: scoped.declaration.multipleOf === 1 ? "integer" : "number",
      };
    case "bool":
      return { type: "boolean" };
    case "bytes":
      return { type: "string", contentEncoding: "base64" };
    case "any":
      return {};
    case "never":
      return { not: {} };
    case "tuple": {
      const positions = elementsOf(scoped).map((position) =>
        emit(within(scoped, position), refer),
      );
      return {
        type: "array",
        prefixItems: positions,
        minItems: positions.length,
        maxItems: positions.length,
      };
    }
    case "ref":
      return REFERENCE;
    case "array":
    case "sequence":
      return { type: "array", items: element() };
    // A stream may never end, so no JSON value is the whole of one.
    case "stream":
      return { not: {}, "x-bdp-stream": true };
    case "set":
      return { type: "array", items: element(), uniqueItems: true };
    default:
      return assertNever(name);
  }
}

function emitRecord(
  record: EffectiveRecord,
  refer: Refer,
  options: Readonly<{ tag?: string; form?: Form }> = {},
): Metadata {
  const { tag, form = "stored" } = options;
  const isComputed = ({ declaration }: Scoped): boolean =>
    declaration.access === "computed";
  const entries = [...record.properties].filter(
    ([, property]) => form === "read" || !isComputed(property),
  );
  const required = entries
    .filter(
      ([, property]) =>
        property.declaration.optional !== true && !isComputed(property),
    )
    .map(([name]) => name);
  const properties = new Map<string, JsonValue>(
    entries.map(([name, property]) => {
      const inherited = record.narrowed.get(name);
      const narrowed =
        inherited === undefined ? undefined : (
          recordSchema(record).properties.find((item) => item.name === name)
            ?.type
        );
      if (narrowed?.kind === "never") return [name, false] as const;
      if (inherited !== undefined && narrowed?.kind === "d-u")
        return [
          name,
          {
            allOf: [...inherited, property].map((declared) =>
              emit(declared, refer),
            ),
          },
        ] as const;
      const fallback = property.declaration.default;
      return [
        name,
        {
          ...emit(property, refer),
          ...(fallback === undefined ? {} : { default: fallback }),
        },
      ] as const;
    }),
  );
  if (tag !== undefined) {
    properties.set("kind", { const: tag });
    required.push("kind");
  }
  return {
    type: "object",
    properties: Object.fromEntries(properties),
    additionalProperties:
      record.additional === undefined ? false : emit(record.additional, refer),
    ...(required.length === 0 ? {} : { required }),
  };
}

// The bead type a Core representation is of. Its body position names a type
// parameter, and a bead type bound there stands for the state a read serves.
function representedType(source: Scoped): Instance | undefined {
  const scoped = dereference(source);
  const { type } = scoped.declaration;
  if (source === scoped || source.space.authority !== CORE) return undefined;
  const target = type === undefined ? undefined : targetOf(scoped, type);
  return target?.kind === "instance" && target.instance.member.kind === "type" ?
      target.instance
    : undefined;
}

// The concrete types whose resources are of a bead type, itself included, over
// every installed package. The root has them all, so its representation is
// open and lists none.
function concreteTypesOf({ member }: Instance): ReadonlyArray<Instance> {
  if (member.space.authority === MODEL && member.path === modelMember.bead)
    return [];
  const descends = (instance: Instance): boolean => {
    const { space, path } = instance.member;
    if (space === member.space && path === member.path) return true;
    const parent = parentOf(instance.scoped);
    return parent !== undefined && descends(parent);
  };
  return [...member.space.installed.values()]
    .flatMap(({ members }) => [...members.values()])
    .flatMap((candidate) =>
      (
        candidate.kind === "type" &&
        candidate.declaration.abstract !== true &&
        descends(instantiate(candidate))
      ) ?
        [instantiate(candidate)]
      : [],
    );
}
