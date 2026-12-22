import { asNodeId } from "@nicia-ai/typegraph";
import { z } from "zod";

import { isLive, type LiveResource, type Resource } from "../../contracts.ts";
import {
  type CallFrame,
  callFrameSchema,
  type ChangeEvent,
  changeEventSchema,
} from "../../contracts/transfer.ts";
import type { Origin } from "../../domain/computed.ts";
import { toJson } from "../../domain/json.ts";
import type { Catalog } from "../../domain/packages/catalog.ts";
import { localTarget, occurrencesOf } from "../../domain/references.ts";
import type { StagedChange } from "../../engine/workspace.ts";
import {
  compositeId,
  type Frame,
  frameProps,
  type GraphTransaction,
  nodeProps,
  NOT_SUPERSEDED,
  orderKey,
  type Reference,
  type ResourceHead,
  resourceProps,
  type ResourceRow,
  type Revision,
  revisionProps,
  type RevisionRow,
} from "../../graph.ts";
import { parseJsonWith } from "../../parsing.ts";
import { assertNever, requireDefined } from "../../result.ts";
import { parseStored } from "./state.ts";

// The append-only revision log, the heads it leaves current and the references
// those heads hold. A revision's ordinal is its event's place in the changes.

const SCAN_BATCH = 200;

const headNode = (id: string) => asNodeId<typeof ResourceHead>(id);
const revisionNode = (id: string, rev: string) =>
  asNodeId<typeof Revision>(compositeId(id, rev));

export async function readRevision(
  tx: GraphTransaction,
  input: Readonly<{ id: string; rev: string }>,
): Promise<Resource | undefined> {
  const node = await tx.nodes.BdpRevision.getById(
    revisionNode(input.id, input.rev),
  );
  return node === undefined ? undefined : (
      parseStored(nodeProps(revisionProps, node).representation)
    );
}

export async function readHead(
  tx: GraphTransaction,
  id: string,
): Promise<Resource | undefined> {
  const node = await tx.nodes.BdpResource.getById(headNode(id));
  if (node === undefined) return undefined;
  const { head } = nodeProps(resourceProps, node);
  return requireDefined(
    await readRevision(tx, { id, rev: head }),
    "A head names a missing revision",
  );
}

export async function referrersOf(
  tx: GraphTransaction,
  id: string,
): Promise<ReadonlyArray<string>> {
  const nodes = await tx.nodes.BdpReference.find({
    where: (row) => row.targetId.eq(id),
  });
  return nodes.map(({ ownerId }) => ownerId);
}

// Live resources after an ID, in the byte order of their IDs.
export async function liveAfter(
  tx: GraphTransaction,
  input: Readonly<{ after: string; limit: number }>,
): Promise<ReadonlyArray<LiveResource>> {
  const rows = await tx
    .query()
    .from("BdpResource", "r")
    .whereNode("r", (r) => r.presence.eq("live"))
    .whereNode("r", (r) => r.orderKey.gt(orderKey(input.after)))
    .orderBy("r", "orderKey", "asc")
    .limit(input.limit)
    .select(({ r }) => ({ id: r.resourceId, head: r.head }))
    .execute();
  const nodes = await tx.nodes.BdpRevision.getByIds(
    rows.map(({ id, head }) => revisionNode(id, head)),
  );
  return nodes.map((node) => {
    const resource = parseStored(
      nodeProps(
        revisionProps,
        requireDefined(node, "A head names a missing revision"),
      ).representation,
    );
    return requireDefined(
      isLive(resource) ? resource : undefined,
      "A live head names a tombstone",
    );
  });
}

export async function everyLive(
  tx: GraphTransaction,
): Promise<ReadonlyArray<LiveResource>> {
  const found: LiveResource[] = [];
  for (let after = ""; ; after = found.at(-1)?.id.id ?? "") {
    const batch = await liveAfter(tx, { after, limit: SCAN_BATCH });
    found.push(...batch);
    if (batch.length < SCAN_BATCH) return found;
  }
}

// The first revision of every identity, in the order they were created. Its
// provenance is parsed only for a reader that asks.
export async function originsOf(
  tx: GraphTransaction,
): Promise<ReadonlyMap<string, Origin>> {
  const rows = await tx
    .query()
    .from("BdpRevision", "v")
    .whereNode("v", (v) => v.change.eq("created"))
    .orderBy("v", "ordinal", "asc")
    .select(({ v }) => ({
      id: v.resourceId,
      ordinal: v.ordinal,
      representation: v.representation,
    }))
    .execute();
  const origins = new Map<string, Origin>();
  for (const { id, ordinal, representation } of rows)
    if (!origins.has(id))
      origins.set(id, {
        order: ordinal,
        provenance: () => parseStored(representation).provenance,
      });
  return origins;
}

// What ties an event to the Call behind it.
const correlationSchema = z
  .strictObject({
    cause: z.string(),
    callId: z.string(),
    causedBy: z.string().optional(),
    calledBy: z.string().optional(),
  })
  .partial()
  .readonly();
export type Correlation = z.infer<typeof correlationSchema>;

export type Commit = Readonly<{
  transaction: string;
  changes: ReadonlyArray<StagedChange>;
}>;

// Appends each commit's revisions at the ordinals after `from` and moves every
// head they advance. Answers with the last ordinal used.
export async function appendCommits(
  tx: GraphTransaction,
  input: Readonly<{
    catalog: Catalog;
    commits: ReadonlyArray<Commit>;
    from: number;
    at: string;
    correlation: Correlation;
  }>,
): Promise<number> {
  const { catalog, commits, at } = input;
  const correlation = JSON.stringify(input.correlation);
  let ordinal = input.from;
  for (const { transaction, changes } of commits)
    for (const [index, { change, resource }] of changes.entries()) {
      ordinal += 1;
      const { id, rev } = resource.id;
      const revision = requireDefined(rev, "A stored revision needs a token");
      const origin = await moveHead(tx, { resource, revision, ordinal });
      await tx.nodes.BdpRevision.create(
        {
          resourceId: id,
          revision,
          ordinal,
          origin,
          supersededAt: NOT_SUPERSEDED,
          change,
          representation: JSON.stringify(toJson(resource)),
          transaction,
          lastInTransaction: index === changes.length - 1,
          at,
          correlation,
        },
        { id: revisionNode(id, revision) },
      );
      await indexReferences(tx, { catalog, resource });
    }
  return ordinal;
}

// Answers with the ordinal of the identity's first revision.
async function moveHead(
  tx: GraphTransaction,
  input: Readonly<{ resource: Resource; revision: string; ordinal: number }>,
): Promise<number> {
  const { resource, revision, ordinal } = input;
  const { id } = resource.id;
  const presence = isLive(resource) ? "live" : "retired";
  const prior = await tx.nodes.BdpResource.getById(headNode(id));
  if (prior === undefined) {
    await tx.nodes.BdpResource.create(
      {
        resourceId: id,
        orderKey: orderKey(id),
        origin: ordinal,
        head: revision,
        presence,
      } satisfies ResourceRow,
      { id: headNode(id) },
    );
    return ordinal;
  }
  await tx.nodes.BdpRevision.update(revisionNode(id, prior.head), {
    supersededAt: ordinal,
  });
  await tx.nodes.BdpResource.update(headNode(id), {
    head: revision,
    presence,
  });
  return prior.origin;
}

async function indexReferences(
  tx: GraphTransaction,
  input: Readonly<{ catalog: Catalog; resource: Resource }>,
): Promise<void> {
  const { catalog, resource } = input;
  const { id } = resource.id;
  const held = await tx.nodes.BdpReference.find({
    where: (row) => row.ownerId.eq(id),
  });
  const targets = new Set(
    isLive(resource) ?
      occurrencesOf(catalog, resource).flatMap(({ target }) => {
        const local = localTarget(target);
        return local === undefined ? [] : [local];
      })
    : [],
  );
  for (const node of held)
    if (!targets.delete(node.targetId))
      await tx.nodes.BdpReference.hardDelete(node.id);
  for (const targetId of targets)
    await tx.nodes.BdpReference.create(
      { ownerId: id, targetId },
      { id: asNodeId<typeof Reference>(compositeId(id, targetId)) },
    );
}

export async function appendFrame(
  tx: GraphTransaction,
  frame: CallFrame,
): Promise<void> {
  await tx.nodes.BdpCallFrame.create(
    { ordinal: frame.ordinal, event: JSON.stringify(toJson(frame)) },
    { id: asNodeId<typeof Frame>(String(frame.ordinal)) },
  );
}

export async function revisionRows(
  tx: GraphTransaction,
  input: Readonly<{
    after: number;
    through: number;
    limit: number;
    // One resource's history.
    of?: string;
  }>,
): Promise<ReadonlyArray<RevisionRow>> {
  const { after, through, limit, of } = input;
  const range = tx
    .query()
    .from("BdpRevision", "r")
    .whereNode("r", (r) => r.ordinal.gt(after))
    .whereNode("r", (r) => r.ordinal.lte(through));
  const chosen =
    of === undefined ? range : range.whereNode("r", (r) => r.resourceId.eq(of));
  const rows = await chosen
    .orderBy("r", "ordinal", "asc")
    .limit(limit)
    .select(({ r }) => r)
    .execute();
  return rows.map((row) => nodeProps(revisionProps, row));
}

// The live revisions current at `through`, in the order their identities were
// created, which an edit leaves alone.
export async function headRows(
  tx: GraphTransaction,
  input: Readonly<{ afterOrigin: number; through: number; limit: number }>,
): Promise<ReadonlyArray<RevisionRow>> {
  const { afterOrigin, through, limit } = input;
  const rows = await tx
    .query()
    .from("BdpRevision", "r")
    .whereNode("r", (r) => r.origin.gt(afterOrigin))
    .whereNode("r", (r) =>
      r.ordinal
        .lte(through)
        .and(r.supersededAt.gt(through))
        .and(r.change.neq("deleted")),
    )
    .orderBy("r", "origin", "asc")
    .limit(limit)
    .select(({ r }) => r)
    .execute();
  return rows.map((row) => nodeProps(revisionProps, row));
}

async function frameRows(
  tx: GraphTransaction,
  input: Readonly<{ after: number; through: number; limit: number }>,
): Promise<ReadonlyArray<CallFrame>> {
  const { after, through, limit } = input;
  const rows = await tx
    .query()
    .from("BdpCallFrame", "f")
    .whereNode("f", (f) => f.ordinal.gt(after))
    .whereNode("f", (f) => f.ordinal.lte(through))
    .orderBy("f", "ordinal", "asc")
    .limit(limit)
    .select(({ f }) => ({ ordinal: f.ordinal, event: f.event }))
    .execute();
  return rows.map((row) => {
    const frame = parseJsonWith(frameProps.parse(row).event, callFrameSchema);
    return requireDefined(
      frame.ok ? frame.value : undefined,
      "A stored call frame is invalid",
    );
  });
}

function eventOf(row: RevisionRow): ChangeEvent {
  const resource = parseStored(row.representation);
  const correlation = parseJsonWith(row.correlation, correlationSchema);
  const envelope = {
    ordinal: row.ordinal,
    at: row.at,
    ...(correlation.ok ? correlation.value : {}),
    transaction: row.transaction,
    lastInTransaction: row.lastInTransaction,
    subject: resource.id,
    subjectType: resource.type,
    ...(resource.authority === undefined ?
      {}
    : { subjectAuthority: resource.authority }),
  };
  switch (row.change) {
    case "created":
      return changeEventSchema.parse({
        ...envelope,
        kind: "created",
        representation: resource,
      });
    case "updated":
      return changeEventSchema.parse({
        ...envelope,
        kind: "updated",
        content: { kind: "full", representation: resource },
      });
    case "deleted":
      return changeEventSchema.parse({
        ...envelope,
        kind: "deleted",
        provenance: resource.provenance,
      });
    default:
      return assertNever(row.change);
  }
}

// The events after an ordinal, resource changes and call frames as one order.
export async function eventsAfter(
  tx: GraphTransaction,
  input: Readonly<{ after: number; through: number; limit: number }>,
): Promise<ReadonlyArray<ChangeEvent>> {
  const revisions = await revisionRows(tx, input);
  const frames = await frameRows(tx, input);
  return [...revisions.map(eventOf), ...frames]
    .toSorted((left, right) => left.ordinal - right.ordinal)
    .slice(0, input.limit);
}
