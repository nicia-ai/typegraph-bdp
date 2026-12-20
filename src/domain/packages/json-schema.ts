import type { JsonValue, Metadata } from "../../contracts.ts";
import { assertNever } from "../../result.ts";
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
  const pending: Instance[] = [];
  const refer = (instance: Instance): Metadata => {
    if (!definitions.has(instance.name)) {
      definitions.set(instance.name, {});
      pending.push(instance);
    }
    return { $ref: `#/$defs/${instance.name}` };
  };
  const settle = (): void => {
    for (let next = pending.shift(); next !== undefined; next = pending.shift())
      definitions.set(next.name, emit(next.scoped, refer));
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

type Refer = (instance: Instance) => Metadata;

function emit(source: Scoped, refer: Refer): Metadata {
  const scoped = dereference(source);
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
        emitRecord(effectiveRecord(within(scoped, arm)), refer, tag),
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
      return { type: "array", items: element() };
    case "sequence":
    case "stream":
      return { type: "array", items: element(), "x-bdp-sequence": true };
    case "set":
      return { type: "array", items: element(), uniqueItems: true };
    default:
      return assertNever(name);
  }
}

export function elementOf(scoped: Scoped): Declaration {
  const { items, type } = scoped.declaration;
  if (items === undefined)
    throw invalidPackage(scoped.space.name, `${type ?? "array"} needs items`);
  return items;
}

function emitRecord(
  record: EffectiveRecord,
  refer: Refer,
  tag?: string,
): Metadata {
  const entries = [...record.properties];
  const required = entries
    .filter(([, property]) => property.declaration.optional !== true)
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
