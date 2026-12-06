import { randomUUID } from "node:crypto";

import { asNodeId } from "@nicia-ai/typegraph";

import {
  type Resource,
  type ResourceId,
  resourceIdSchema,
} from "../../contracts.ts";
import {
  configuredIntrinsics,
  type IntrinsicDescriptors,
  type IntrinsicEffect,
  type IntrinsicEvent,
  intrinsicStateAt,
  isVersionedIntrinsic,
  transitionIntrinsic,
  type VersionedIntrinsic,
} from "../../domain/intrinsic-lifecycle.ts";
import { AppError, ValidationError } from "../../errors.ts";
import {
  type GraphTransaction,
  intrinsicProps,
  type IntrinsicRevision,
  nodeProps,
  type StoredNode,
} from "../../graph.ts";
import { assertNever } from "../../result.ts";
import { latestRevisionNode, resourceFrom } from "./revision.ts";
import {
  advanceScope,
  registerIdentity,
  registerType,
  scopeState,
} from "./scope.ts";

function storedIntrinsic(node: StoredNode) {
  const row = nodeProps(intrinsicProps, node);
  const resource = resourceFrom(row);
  if (!isVersionedIntrinsic(resource))
    throw new AppError("internal", "Invalid intrinsic revision in TypeGraph");
  return { ...row, resource };
}

type IntrinsicCoordinate = Readonly<{ id: ResourceId; cut: number }>;

async function latestIntrinsic(
  tx: GraphTransaction,
  { id, cut }: IntrinsicCoordinate,
) {
  const node = await latestRevisionNode(tx, {
    kind: "BdpIntrinsicRevision",
    id,
    cut,
  });
  return node === undefined ? undefined : storedIntrinsic(node);
}

export async function intrinsicAt(
  tx: GraphTransaction,
  input: IntrinsicCoordinate,
): Promise<Resource | undefined> {
  const state = intrinsicStateAt(await latestIntrinsic(tx, input), input.cut);
  return state.phase === "active" ? state.resource : undefined;
}

function nodeId(ref: Readonly<{ id: ResourceId; revision: string }>) {
  return asNodeId<typeof IntrinsicRevision>(
    JSON.stringify([ref.id, ref.revision]),
  );
}

export async function pinnedIntrinsic(
  tx: GraphTransaction,
  ref: Readonly<{ id: ResourceId; revision: string }>,
): Promise<VersionedIntrinsic | undefined> {
  const row = await tx.nodes.BdpIntrinsicRevision.getById(nodeId(ref));
  return row === undefined ? undefined : storedIntrinsic(row).resource;
}

type Activation = Readonly<{
  tx: GraphTransaction;
  id: ResourceId;
  ordinal: number;
}>;

async function applyEffect(
  { tx, id, ordinal }: Activation,
  effect: IntrinsicEffect,
): Promise<void> {
  switch (effect.kind) {
    case "register":
      await registerIdentity(tx, { id, source: "intrinsic", ordinal });
      return;
    case "end":
      await tx.nodes.BdpIntrinsicRevision.update(
        nodeId({ id, revision: effect.revision }),
        { endedAt: ordinal },
      );
      return;
    case "append": {
      const { descriptorRevision, resource } = effect;
      await tx.nodes.BdpIntrinsicRevision.create(
        {
          ordinal,
          resourceId: id,
          representation: JSON.stringify(resource),
          descriptorRevision,
        },
        { id: nodeId({ id, revision: resource.id.rev }) },
      );
      await registerType(tx, { id, type: resource.type });
      return;
    }
    default:
      assertNever(effect);
  }
}

async function configurationEvent(
  tx: GraphTransaction,
  input: Readonly<{
    id: ResourceId;
    descriptor: VersionedIntrinsic | undefined;
  }>,
): Promise<IntrinsicEvent> {
  const { id, descriptor } = input;
  if (descriptor === undefined) return { kind: "withdraw" };
  return {
    kind: "activate",
    descriptor,
    earlier: await pinnedIntrinsic(tx, { id, revision: descriptor.id.rev }),
    freshRevision: randomUUID(),
  };
}

export async function activateIntrinsics(
  tx: GraphTransaction,
  descriptors: IntrinsicDescriptors,
  beforeCommit: (() => void) | undefined,
): Promise<void> {
  const configured = new Map(
    configuredIntrinsics(descriptors).map((descriptor) => [
      resourceIdSchema.parse(descriptor.id.id),
      descriptor,
    ]),
  );
  const existing = await tx.nodes.BdpInventory.find({
    where: (node) => node.source.eq("intrinsic"),
  });
  const ids = new Set([
    ...existing.map((node) => resourceIdSchema.parse(node.resourceId)),
    ...configured.keys(),
  ]);
  const state = await scopeState(tx);
  // Materialized descriptors share snapshot semantics but are outside the durable changefeed.
  const cut = state.intrinsicOrdinal;
  const ordinal = cut + 1;
  let changed = false;
  for (const id of ids) {
    const step = transitionIntrinsic(
      intrinsicStateAt(await latestIntrinsic(tx, { id, cut }), cut),
      await configurationEvent(tx, { id, descriptor: configured.get(id) }),
    );
    if (!step.ok) {
      throw new ValidationError(
        "Intrinsic revision already identifies a different resource",
        { cause: step.error },
      );
    }
    for (const effect of step.value.effects)
      await applyEffect({ tx, id, ordinal }, effect);
    if (step.value.effects.length > 0) changed = true;
  }
  if (changed) {
    await advanceScope(tx, { intrinsicOrdinal: ordinal });
    beforeCommit?.();
  }
}
