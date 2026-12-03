import { randomUUID } from "node:crypto";

import { asNodeId } from "@nicia-ai/typegraph";

import {
  type Resource,
  type ResourceId,
  resourceIdSchema,
  resourceSchema,
} from "../../contracts.ts";
import {
  type IntrinsicEffect,
  intrinsicStateAt,
  transitionIntrinsic,
} from "../../domain/intrinsic-lifecycle.ts";
import { isReservedId } from "../../domain/resource-id.ts";
import { ValidationError } from "../../errors.ts";
import {
  type GraphTransaction,
  intrinsicProps,
  type IntrinsicRevision,
  stateId,
} from "../../graph.ts";
import { assertNever, requireDefined } from "../../result.ts";
import { resourceFrom } from "./revision.ts";
import { registerIdentity, scopeState } from "./scope.ts";

function parseIntrinsicRow(
  row: Readonly<{ kind: unknown; id: unknown; meta: unknown }>,
) {
  const { kind: _kind, id: _id, meta: _meta, ...props } = row;
  return intrinsicProps.parse(props);
}

type IntrinsicCoordinate = Readonly<{ id: ResourceId; cut: number }>;

function latestIntrinsic(
  tx: GraphTransaction,
  { id, cut }: IntrinsicCoordinate,
) {
  return tx
    .query()
    .from("BdpIntrinsicRevision", "r")
    .whereNode("r", (r) => r.resourceId.eq(id))
    .whereNode("r", (r) => r.ordinal.lte(cut))
    .orderBy("r", "ordinal", "desc")
    .limit(1)
    .select(({ r }) => r)
    .execute();
}

export async function intrinsicAt(
  tx: GraphTransaction,
  input: IntrinsicCoordinate,
): Promise<Resource | undefined> {
  const [node] = await latestIntrinsic(tx, input);
  if (node === undefined) return undefined;
  const row = parseIntrinsicRow(node);
  return intrinsicStateAt(row, input.cut).phase === "active" ?
      resourceFrom(row)
    : undefined;
}

function nodeId(ref: Readonly<{ id: ResourceId; revision: string }>) {
  return asNodeId<typeof IntrinsicRevision>(
    JSON.stringify([ref.id, ref.revision]),
  );
}

export async function pinnedIntrinsic(
  tx: GraphTransaction,
  ref: Readonly<{ id: ResourceId; revision: string }>,
): Promise<Resource | undefined> {
  const row = await tx.nodes.BdpIntrinsicRevision.getById(nodeId(ref));
  return row === undefined ? undefined : resourceFrom(parseIntrinsicRow(row));
}

type Descriptor = Readonly<{ resource: Resource; revision: string }>;

function desiredIntrinsics(
  resources: ReadonlyArray<Resource>,
): Map<ResourceId, Descriptor> {
  const desired = new Map<ResourceId, Descriptor>();
  for (const input of resources) {
    const resource = resourceSchema.parse(input);
    const id = resourceIdSchema.parse(resource.id.id);
    const revision = resource.id.rev;
    if (
      !isReservedId(id) ||
      desired.has(id) ||
      revision === undefined ||
      resource.id.scope !== undefined ||
      resource.storageClass !== "intrinsic" ||
      resource.retired === true
    ) {
      throw new ValidationError(
        "Expected unique local versioned intrinsic resources",
      );
    }
    desired.set(id, { resource, revision });
  }
  return desired;
}

function verifyDescriptor(stored: Resource, incoming: Resource): void {
  if (
    JSON.stringify({ ...stored, id: incoming.id }) !== JSON.stringify(incoming)
  ) {
    throw new ValidationError(
      "Intrinsic revision already identifies a different resource",
    );
  }
}

type Activation = Readonly<{
  tx: GraphTransaction;
  id: ResourceId;
  ordinal: number;
  active: Readonly<{ nodeId: string; resource: Resource }> | undefined;
  configured: Descriptor | undefined;
}>;

async function applyEffect(
  activation: Activation,
  effect: IntrinsicEffect,
): Promise<void> {
  const { tx, id, ordinal, active, configured } = activation;
  switch (effect.kind) {
    case "verify":
      verifyDescriptor(
        requireDefined(active, "Active intrinsic missing").resource,
        requireDefined(configured, "Configured intrinsic missing").resource,
      );
      return;
    case "register":
      await registerIdentity(tx, { id, source: "intrinsic", ordinal });
      return;
    case "end":
      await tx.nodes.BdpIntrinsicRevision.update(
        asNodeId<typeof IntrinsicRevision>(
          requireDefined(active, "Active intrinsic missing").nodeId,
        ),
        { endedAt: ordinal },
      );
      return;
    case "append": {
      const { descriptorRevision } = effect;
      const { resource } = requireDefined(
        configured,
        "Configured intrinsic missing",
      );
      // A reactivated descriptor keeps its earlier pinned revision intact.
      const known = await pinnedIntrinsic(tx, {
        id,
        revision: descriptorRevision,
      });
      if (known !== undefined) verifyDescriptor(known, resource);
      const revision = known === undefined ? descriptorRevision : randomUUID();
      await tx.nodes.BdpIntrinsicRevision.create(
        {
          ordinal,
          resourceId: id,
          representation: JSON.stringify({
            ...resource,
            id: { id, rev: revision },
          }),
          descriptorRevision,
        },
        { id: nodeId({ id, revision }) },
      );
      return;
    }
    default:
      assertNever(effect);
  }
}

export async function activateIntrinsics(
  tx: GraphTransaction,
  resources: ReadonlyArray<Resource>,
  beforeCommit: (() => void) | undefined,
): Promise<void> {
  const desired = desiredIntrinsics(resources);
  const existing = await tx.nodes.BdpInventory.find({
    where: (node) => node.source.eq("intrinsic"),
  });
  const ids = new Set([
    ...existing.map((node) => resourceIdSchema.parse(node.resourceId)),
    ...desired.keys(),
  ]);
  const state = await scopeState(tx);
  // Materialized descriptors share snapshot semantics but are outside the durable changefeed.
  const cut = state.intrinsicOrdinal;
  const ordinal = cut + 1;
  let changed = false;
  for (const id of ids) {
    const configured = desired.get(id);
    const [node] = await latestIntrinsic(tx, { id, cut });
    const latest = node === undefined ? undefined : parseIntrinsicRow(node);
    const current = intrinsicStateAt(latest, cut);
    const { effects } = transitionIntrinsic(
      current,
      configured === undefined ?
        { kind: "withdraw" }
      : { kind: "activate", descriptorRevision: configured.revision },
    );
    const activation: Activation = {
      tx,
      id,
      ordinal,
      active:
        (
          current.phase === "active" &&
          node !== undefined &&
          latest !== undefined
        ) ?
          { nodeId: node.id, resource: resourceFrom(latest) }
        : undefined,
      configured,
    };
    for (const effect of effects) {
      await applyEffect(activation, effect);
      if (effect.kind !== "verify") changed = true;
    }
  }
  if (changed) {
    await tx.nodes.BdpScopeState.update(stateId, { intrinsicOrdinal: ordinal });
    beforeCommit?.();
  }
}
