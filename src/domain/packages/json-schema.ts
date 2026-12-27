import type { JsonValue, Metadata } from "../../contracts.ts";
import { assertNever } from "../../result.ts";
import { canonicalJson } from "../json.ts";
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
  representedType,
  type Scoped,
  targetOf,
  within,
} from "./instances.ts";
import { invalidPackage } from "./namespace.ts";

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

// A self-contained schema for one declaration.
export function standaloneSchema(scoped: Scoped): Metadata {
  const emitter = createSchemaEmitter();
  const schema = emitter.schemaOf(scoped);
  const definitions = emitter.definitions();
  return Object.keys(definitions).length === 0 ?
      schema
    : { ...schema, $defs: definitions };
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
  const properties = new Map<string, Metadata>(
    entries.map(([name, property]) => {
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
