import {
  asNodeId,
  defineGraph,
  defineNode,
  type TransactionContext,
} from "@nicia-ai/typegraph";
import { defineNodeIndex } from "@nicia-ai/typegraph/indexes";
import { z } from "zod";

import {
  type ResourceId,
  resourceIdSchema,
  type TypeMatch,
} from "./contracts.ts";

// The persisted BDP graph. It names no storage engine, so any TypeGraph backend can hold a scope.

export const revisionProps = z
  .strictObject({
    resourceId: resourceIdSchema,
    ordinal: z.int().positive(),
    representation: z.string(),
    transaction: z.string(),
    cause: z.string().optional(),
    requestMetadata: z.string().optional(),
    replayKey: z.string().optional(),
  })
  .readonly();
export type RevisionRow = z.infer<typeof revisionProps>;

export const Revision = defineNode("BdpRevision", {
  schema: revisionProps.unwrap(),
});
export const intrinsicProps = z
  .strictObject({
    resourceId: resourceIdSchema,
    ordinal: z.int().positive(),
    representation: z.string(),
    descriptorRevision: z.string().min(1),
    endedAt: z.int().positive().optional(),
  })
  .readonly();
export const IntrinsicRevision = defineNode("BdpIntrinsicRevision", {
  schema: intrinsicProps.unwrap(),
});
export const inventorySourceSchema = z.enum(["durable", "intrinsic"]);
export type InventorySource = z.infer<typeof inventorySourceSchema>;
export const inventoryProps = z
  .strictObject({
    resourceId: resourceIdSchema,
    source: inventorySourceSchema,
    orderKey: z.string(),
    firstOrdinal: z.int().positive(),
  })
  .readonly();
export const Inventory = defineNode("BdpInventory", {
  schema: inventoryProps.unwrap(),
});
// Each type an identity has held, beside the identity's inventory entry. A
// list filtered by type reads its candidates here instead of every identity.
const typedProps = z
  .strictObject({
    resourceId: resourceIdSchema,
    source: inventorySourceSchema,
    typeKey: z.string(),
    orderKey: z.string(),
    firstOrdinal: z.int().positive(),
  })
  .readonly();
export const Typed = defineNode("BdpTyped", {
  schema: typedProps.unwrap(),
});
export const stateProps = z
  .strictObject({
    key: z.uuid(),
    ordinal: z.int().nonnegative(),
    intrinsicOrdinal: z.int().nonnegative(),
  })
  .readonly();
export type ScopeState = z.infer<typeof stateProps>;
const State = defineNode("BdpScopeState", {
  schema: stateProps.unwrap(),
});

export const graph = defineGraph({
  id: "bdp",
  nodes: {
    // A commit writes one revision at the ordinal after the scope's, so a second
    // revision at one ordinal means two writers read the same scope state.
    BdpRevision: {
      type: Revision,
      unique: [
        {
          name: "bdp_revision_ordinal_unique",
          fields: ["ordinal"],
          scope: "kind",
          collation: "binary",
        },
      ],
    },
    BdpScopeState: { type: State },
    BdpInventory: { type: Inventory },
    BdpTyped: { type: Typed },
    BdpIntrinsicRevision: {
      type: IntrinsicRevision,
      unique: [
        {
          name: "bdp_intrinsic_revision_unique",
          fields: ["resourceId", "ordinal"],
          scope: "kind",
          collation: "binary",
        },
      ],
    },
  },
  edges: {},
  indexes: [
    // The physical (graph, kind, resourceId, ordinal) index serves both histories.
    defineNodeIndex(Revision, {
      name: "bdp_resource_revision",
      fields: ["resourceId", "ordinal"],
    }),
    defineNodeIndex(Revision, {
      name: "bdp_revision_ordinal",
      fields: ["ordinal"],
    }),
    defineNodeIndex(Revision, {
      name: "bdp_create_replay",
      fields: ["replayKey"],
    }),
    defineNodeIndex(Inventory, {
      name: "bdp_inventory_order",
      fields: ["orderKey"],
    }),
    defineNodeIndex(Inventory, {
      name: "bdp_inventory_source_order",
      fields: ["source", "orderKey"],
    }),
    defineNodeIndex(Typed, {
      name: "bdp_typed_order",
      fields: ["typeKey", "orderKey"],
    }),
  ],
});

export type GraphTransaction = Pick<
  TransactionContext<typeof graph>,
  "nodes" | "query"
>;
export const stateId = asNodeId<typeof State>("scope");

// A node as TypeGraph returns it: its props beside its kind, id, and metadata.
export type StoredNode = Readonly<{
  kind: unknown;
  id: unknown;
  meta: unknown;
}>;

export function nodeProps<T>(schema: z.ZodType<T>, node: StoredNode): T {
  const { kind: _kind, id: _id, meta: _meta, ...props } = node;
  return schema.parse(props);
}

// Fixed-width big-endian code units: comparing two keys in any engine's text
// collation orders them as compareCodeUnits orders their strings, and one
// key starts with another exactly when its string does.
function codeUnitKey(text: string): string {
  return Buffer.from(text, "utf16le").swap16().toString("hex");
}

export function orderKey(id: ResourceId): string {
  return codeUnitKey(id);
}

// A type path closed by its separator, so a key range over the closed path
// holds the type and every type beneath it, and no other.
export function typeKey(type: string): string {
  return codeUnitKey(`${type}/`);
}

// The type keys an is-type condition matches: the closed path itself, or, for
// is-a, the half-open range up to the path closed by the character after "/".
type TypeKeys =
  | Readonly<{ match: "exact"; key: string }>
  | Readonly<{ match: "is-a"; from: string; to: string }>;
export function typeKeys(
  input: Readonly<{ type: string; match: TypeMatch }>,
): TypeKeys {
  const { type, match } = input;
  return match === "exact" ?
      { match, key: typeKey(type) }
    : { match, from: typeKey(type), to: codeUnitKey(`${type}0`) };
}
