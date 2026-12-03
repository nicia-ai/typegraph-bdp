import { asNodeId } from "@nicia-ai/typegraph";

import type { Resource, ResourceId } from "../../contracts.ts";
import {
  type GraphTransaction,
  type Inventory,
  type InventorySource,
  orderKey,
  revisionProps,
  type ScopeState,
  stateId,
  stateProps,
} from "../../graph.ts";
import { requireDefined } from "../../result.ts";
import { resourceFrom } from "./revision.ts";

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

export async function currentAt(
  tx: GraphTransaction,
  input: Readonly<{ id: ResourceId; cut?: number }>,
): Promise<Resource | undefined> {
  const { id, cut = Number.MAX_SAFE_INTEGER } = input;
  const [row] = await tx
    .query()
    .from("BdpRevision", "r")
    .whereNode("r", (r) => r.resourceId.eq(id))
    .whereNode("r", (r) => r.ordinal.lte(cut))
    .orderBy("r", "ordinal", "desc")
    .limit(1)
    .select(({ r }) => ({
      resourceId: r.resourceId,
      ordinal: r.ordinal,
      representation: r.representation,
      transaction: r.transaction,
    }))
    .execute();
  return row === undefined ? undefined : resourceFrom(revisionProps.parse(row));
}

export async function scopeState(tx: GraphTransaction): Promise<ScopeState> {
  const {
    kind: _kind,
    id: _id,
    meta: _meta,
    ...row
  } = requireDefined(
    await tx.nodes.BdpScopeState.getById(stateId),
    "BDP scope state missing",
  );
  return stateProps.parse(row);
}
