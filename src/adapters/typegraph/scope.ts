import { randomUUID } from "node:crypto";

import { asNodeId } from "@nicia-ai/typegraph";

import type { ResourceId } from "../../contracts.ts";
import {
  type GraphTransaction,
  type Inventory,
  type InventorySource,
  nodeProps,
  orderKey,
  type ScopeState,
  stateId,
  stateProps,
  type Typed,
  typeKey,
} from "../../graph.ts";
import { requireDefined } from "../../result.ts";

// The scope state names the last durable and intrinsic ordinals and the key that signs cursors.
// It is created once, when a store first opens the graph.
export async function openScopeState(tx: GraphTransaction): Promise<void> {
  if ((await tx.nodes.BdpScopeState.getById(stateId)) !== undefined) return;
  await tx.nodes.BdpScopeState.create(
    { key: randomUUID(), ordinal: 0, intrinsicOrdinal: 0 },
    { id: stateId },
  );
}

export async function scopeState(tx: GraphTransaction): Promise<ScopeState> {
  return nodeProps(
    stateProps,
    requireDefined(
      await tx.nodes.BdpScopeState.getById(stateId),
      "BDP scope state missing",
    ),
  );
}

// Publishes a commit: every snapshot taken afterwards includes the ordinal.
export async function advanceScope(
  tx: GraphTransaction,
  to: Readonly<{ ordinal: number }> | Readonly<{ intrinsicOrdinal: number }>,
): Promise<void> {
  await tx.nodes.BdpScopeState.update(stateId, to);
}

export async function registerIdentity(
  tx: GraphTransaction,
  input: Readonly<{
    id: ResourceId;
    source: InventorySource;
    ordinal: number;
  }>,
): Promise<void> {
  const { id, source, ordinal } = input;
  await tx.nodes.BdpInventory.create(
    { resourceId: id, source, orderKey: orderKey(id), firstOrdinal: ordinal },
    { id: asNodeId<typeof Inventory>(id) },
  );
}

// Records, once per type, that a registered identity has held the type. The
// row carries the identity's inventory entry, so each of an identity's rows
// stands for it alike in a typed list.
export async function registerType(
  tx: GraphTransaction,
  input: Readonly<{ id: ResourceId; type: string }>,
): Promise<void> {
  const { id, type } = input;
  const nodeId = asNodeId<typeof Typed>(JSON.stringify([id, type]));
  if ((await tx.nodes.BdpTyped.getById(nodeId)) !== undefined) return;
  const { resourceId, source, firstOrdinal } = requireDefined(
    await tx.nodes.BdpInventory.getById(asNodeId<typeof Inventory>(id)),
    "BDP identity missing from the inventory",
  );
  await tx.nodes.BdpTyped.create(
    {
      resourceId,
      source,
      typeKey: typeKey(type),
      orderKey: orderKey(id),
      firstOrdinal,
    },
    { id: nodeId },
  );
}
