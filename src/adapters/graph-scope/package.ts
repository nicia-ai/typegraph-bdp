import type { GraphDef, NodeType } from "@nicia-ai/typegraph";
import { getEmbeddingDimensions } from "@nicia-ai/typegraph/core";
import { z } from "zod";

import { localNameSchema, PROTOCOL_VERSION } from "../../contracts.ts";
import { MODEL } from "../../domain/packages/authorities.ts";
import {
  ARRAY_FACETS,
  type Declaration,
  type Distribution,
  distributionSchema,
  SCALAR_FACETS,
} from "../../domain/packages/distribution.ts";
import { compileRegex } from "../../domain/pattern.ts";
import { isReservedId } from "../../domain/resource-id.ts";
import { ValidationError } from "../../errors.ts";
import { parseWith } from "../../parsing.ts";

// A TypeGraph graph as one BDP package: a bead type per exposed node kind, and
// one per edge kind with its endpoints as typed references.

export type PackageIdentity = Readonly<{
  // The root prefix its types are installed under.
  name: string;
  // The absolute URI that names this one definition. A graph that changes its
  // kinds publishes them under a new authority.
  authority: string;
  version: string;
}>;

type Pair = Readonly<{ from: string; to: string }>;
export type Exposure = Readonly<{
  nodes: ReadonlyArray<Readonly<{ kind: string; type: NodeType }>>;
  edges: ReadonlyArray<
    Readonly<{
      kind: string;
      schema: NodeType["schema"];
      description: string | undefined;
      pairs: ReadonlyArray<Pair>;
    }>
  >;
}>;

type EdgeTargets = GraphDef["edges"][string]["to"];

// An edge declares one target list for all sources, or one per source kind.
function isTargetList(
  targets: EdgeTargets,
): targets is ReadonlyArray<NodeType> {
  return Array.isArray(targets);
}

// The kinds a scope serves, and the endpoints of each edge kind among them.
export function exposureOf(
  graph: GraphDef,
  kinds: ReadonlyArray<string> | undefined,
): Exposure {
  const known = new Set([
    ...Object.keys(graph.nodes),
    ...Object.keys(graph.edges),
  ]);
  const unknown = kinds?.find((kind) => !known.has(kind));
  if (unknown !== undefined)
    throw new ValidationError(`The graph has no node or edge kind ${unknown}`);
  const exposed = new Set(kinds ?? known);
  const unnamed = [...exposed].find(
    (kind) => !localNameSchema.safeParse(kind).success || isReservedId(kind),
  );
  if (unnamed !== undefined)
    throw new ValidationError(`Kind ${unnamed} cannot name a BDP type`);
  const shared = Object.keys(graph.edges).find(
    (kind) => exposed.has(kind) && Object.hasOwn(graph.nodes, kind),
  );
  if (shared !== undefined)
    throw new ValidationError(`${shared} names both a node and an edge kind`);
  const nodes = Object.entries(graph.nodes)
    .filter(([kind]) => exposed.has(kind))
    .map(([kind, registration]) => ({ kind, type: registration.type }));
  const edges = Object.entries(graph.edges)
    .filter(([kind]) => exposed.has(kind))
    .map(([kind, registration]) => {
      const { to } = registration;
      const targetsOf = (source: string): ReadonlyArray<NodeType> =>
        isTargetList(to) ? to : (to[source] ?? []);
      return {
        kind,
        schema: registration.type.schema,
        description: registration.type.description,
        pairs: registration.from
          .flatMap((source) =>
            targetsOf(source.kind).map((target) => ({
              from: source.kind,
              to: target.kind,
            })),
          )
          .filter((pair) => exposed.has(pair.from) && exposed.has(pair.to)),
      };
    });
  const stranded = edges.find(({ pairs }) => pairs.length === 0);
  if (stranded !== undefined)
    throw new ValidationError(
      `Edge kind ${stranded.kind} connects no exposed node kinds`,
    );
  return { nodes, edges };
}

const ENDPOINTS = ["source", "target"] as const;

export function packageOf(
  identity: PackageIdentity,
  { nodes, edges }: Exposure,
): Distribution {
  const { name, authority, version } = identity;
  const distribution = parseWith(distributionSchema, {
    package: name,
    version,
    authority,
    imports: { model: { authority: MODEL, version: PROTOCOL_VERSION } },
    beadTypes: Object.fromEntries<Declaration>([
      ...nodes.map(
        ({ kind, type }) =>
          [
            kind,
            beadType({ kind, schema: type.schema, about: type.description }),
          ] as const,
      ),
      ...edges.map(({ kind, schema, description, pairs }) => {
        const clash = ENDPOINTS.find((end) => Object.hasOwn(schema.shape, end));
        if (clash !== undefined)
          throw new ValidationError(
            `Edge kind ${kind} has a ${clash} property, which names an endpoint here`,
          );
        return [
          kind,
          beadType({
            kind,
            schema,
            about: description,
            endpoints: {
              source: referenceTo(pairs.map(({ from }) => from)),
              target: referenceTo(pairs.map(({ to }) => to)),
            },
          }),
        ] as const;
      }),
    ]),
  });
  if (!distribution.ok) throw new ValidationError(distribution.error);
  return distribution.value;
}

function referenceTo(kinds: ReadonlyArray<string>): Declaration {
  const [only, ...others] = [...new Set(kinds)].map((type): Declaration => ({
    type: "ref",
    arguments: [{ type }],
  }));
  return only === undefined || others.length > 0 ?
      { anyOf: only === undefined ? [] : [only, ...others] }
    : only;
}

function beadType(
  input: Readonly<{
    kind: string;
    schema: z.ZodObject;
    about: string | undefined;
    endpoints?: Readonly<Record<string, Declaration>>;
  }>,
): Declaration {
  const { kind, schema, about, endpoints = {} } = input;
  const { properties = {}, additionalProperties } = declarationOf(
    storedSchema(schema, kind),
  );
  return {
    refines: "model.Bead",
    properties: { ...endpoints, ...properties },
    ...(additionalProperties === undefined ? {} : { additionalProperties }),
    ...(about === undefined ? {} : { about }),
  };
}

// Describes the value TypeGraph stores, which is the schema's parsed output. A
// TypeGraph embedding is a fixed-length number array. Any other type with no
// JSON Schema equivalent refuses the kind.
const storedSchema = (schema: z.ZodObject, kind: string): unknown =>
  z.toJSONSchema(schema, {
    io: "output",
    unrepresentable: ({ zodSchema, path }) => {
      const dimensions =
        zodSchema instanceof z.ZodType ?
          getEmbeddingDimensions(zodSchema)
        : undefined;
      if (dimensions === undefined)
        throw new ValidationError(
          `${[kind, ...path.filter((step) => step !== "properties")].join(".")} has no JSON representation`,
        );
      return {
        type: "array",
        items: { type: "number" },
        minItems: dimensions,
        maxItems: dimensions,
      };
    },
  });

const jsonSchemaSchema = z.looseObject({
  type: z.union([z.string(), z.array(z.string())]).optional(),
  description: z.string().optional(),
  const: z.json().optional(),
  enum: z.array(z.json()).optional(),
  anyOf: z.array(z.unknown()).optional(),
  oneOf: z.array(z.unknown()).optional(),
  properties: z.record(z.string(), z.unknown()).optional(),
  required: z.array(z.string()).optional(),
  additionalProperties: z.unknown().optional(),
  items: z.unknown().optional(),
  pattern: z.string().optional(),
});
type JsonSchema = z.output<typeof jsonSchemaSchema>;

const ANY: Declaration = { type: "any" };
// Keywords with no counterpart among BDP declarations.
const INEXPRESSIBLE = ["$ref", "allOf", "not", "prefixItems", "propertyNames"];

// A JSON Schema as a declaration. One that a declaration cannot express widens
// to `any`, so every stored value still satisfies its published type.
function declarationOf(source: unknown): Declaration {
  const schema = jsonSchemaSchema.safeParse(source);
  if (
    !schema.success ||
    INEXPRESSIBLE.some((name) => Object.hasOwn(schema.data, name))
  )
    return ANY;
  const { const: constant, enum: values, anyOf, oneOf } = schema.data;
  if (constant !== undefined) return { const: constant };
  if (values !== undefined)
    return { anyOf: values.map((value) => ({ const: value })) };
  const options = anyOf ?? oneOf;
  if (options !== undefined) return { anyOf: options.map(declarationOf) };
  const { type } = schema.data;
  return Array.isArray(type) ?
      { anyOf: type.map((one) => typedDeclaration(schema.data, one)) }
    : typedDeclaration(schema.data, type);
}

function typedDeclaration(
  schema: JsonSchema,
  type: string | undefined,
): Declaration {
  switch (type) {
    case "string":
    case "number":
    case "integer":
      return { type, ...facetsOf(schema, SCALAR_FACETS) };
    case "boolean":
      return { type: "bool" };
    case "null":
      return { const: null };
    case "array":
      return {
        type: "array",
        items: schema.items === undefined ? ANY : declarationOf(schema.items),
        ...facetsOf(schema, ARRAY_FACETS),
      };
    case "object":
      return recordDeclaration(schema);
    case undefined:
    default:
      return ANY;
  }
}

function recordDeclaration(schema: JsonSchema): Declaration {
  const { properties = {}, required = [], additionalProperties } = schema;
  const needed = new Set(required);
  return {
    properties: Object.fromEntries(
      Object.entries(properties).map(([name, property]) => {
        const description =
          jsonSchemaSchema.safeParse(property).data?.description;
        return [
          name,
          {
            ...declarationOf(property),
            ...(needed.has(name) ? {} : { optional: true }),
            ...(description === undefined ? {} : { about: description }),
          },
        ];
      }),
    ),
    ...(additionalProperties === false ?
      {}
    : {
        additionalProperties:
          additionalProperties === undefined ? ANY : (
            declarationOf(additionalProperties)
          ),
      }),
  };
}

// The facets a schema sets, less a pattern BDP's matcher does not accept.
const facetsOf = (
  schema: JsonSchema,
  names: ReadonlyArray<string>,
): Readonly<Record<string, unknown>> =>
  Object.fromEntries(
    names.flatMap((name) => {
      const value = schema[name];
      return (
          value === undefined ||
            (name === "pattern" &&
              (typeof value !== "string" || !compileRegex(value).ok))
        ) ?
          []
        : [[name, value]];
    }),
  );
