import {
  asNodeId,
  defineGraph,
  defineNode,
  type TransactionContext,
} from "@nicia-ai/typegraph";
import { defineNodeIndex } from "@nicia-ai/typegraph/indexes";
import { z } from "zod";

import { type ResourceId, resourceIdSchema } from "./contracts.ts";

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
  id: "bdp_sqlite",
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
  ],
});

export type GraphTransaction = Pick<
  TransactionContext<typeof graph>,
  "nodes" | "query"
>;
export const stateId = asNodeId<typeof State>("scope");

export function orderKey(id: ResourceId): string {
  // Fixed-width big-endian code units preserve compareCodePoints ordering in SQLite.
  return Buffer.from(id, "utf16le").swap16().toString("hex");
}
