import { asNodeId } from "@nicia-ai/typegraph";
import { z } from "zod";

import { isLive, type LiveResource, type Resource } from "../../contracts.ts";
import {
  type CallFrame,
  callFrameSchema,
  type ChangeEvent,
  changeEventSchema,
  type Epoch,
} from "../../contracts/transfer.ts";
import type { Origins } from "../../domain/computed.ts";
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
  type Reference,
  type Revision,
  revisionProps,
  type RevisionRow,
} from "../../graph.ts";
import { parseJsonWith } from "../../parsing.ts";
import { assertNever, requireDefined } from "../../result.ts";
import { parseStored, scopeState } from "./state.ts";

// The append-only revision log, the heads it leaves current and the references
// those heads hold. A revision's ordinal is its event's place in the changes.

const SCAN_BATCH = 200;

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
  const head = await headRow(tx, id);
  return head === undefined ? undefined : parseStored(head.representation);
}

async function headRow(
  tx: GraphTransaction,
  id: string,
): Promise<RevisionRow | undefined> {
  const [row] = await tx
    .query()
    .from("BdpRevision", "r")
    .whereNode("r", (r) => r.resourceId.eq(id))
    .orderBy("r", "ordinal", "desc")
    .limit(1)
    .select(({ r }) => r)
    .execute();
  return row === undefined ? undefined : nodeProps(revisionProps, row);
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

// Every resource current now, or when the log ended at `through`, in the order
// their identities were created.
export async function everyLive(
  tx: GraphTransaction,
  through?: number,
): Promise<ReadonlyArray<LiveResource>> {
  const found: LiveResource[] = [];
  for (let afterOrigin = 0; ;) {
    const rows = await headRows(tx, {
      afterOrigin,
      through,
      limit: SCAN_BATCH,
    });
    found.push(...rows.map(liveOf));
    afterOrigin = rows.at(-1)?.origin ?? afterOrigin;
    if (rows.length < SCAN_BATCH) return found;
  }
}

function liveOf({ representation }: RevisionRow): LiveResource {
  const resource = parseStored(representation);
  return requireDefined(
    isLive(resource) ? resource : undefined,
    "A live head names a tombstone",
  );
}

// Where every identity stands in the order they were created.
export async function originsOf(tx: GraphTransaction): Promise<Origins> {
  const rows = await tx
    .query()
    .from("BdpRevision", "r")
    .whereNode("r", (r) => r.supersededAt.eq(NOT_SUPERSEDED))
    .select(({ r }) => ({ id: r.resourceId, origin: r.origin }))
    .execute();
  return new Map(rows.map(({ id, origin }) => [id, origin] as const));
}

// Names the period of existence an identity is in, by the revision that began
// it. A replaced log can hold the same revision, so the epoch is part of it.
export async function incarnationOf(
  tx: GraphTransaction,
  id: string,
): Promise<string | undefined> {
  const [began] = await tx
    .query()
    .from("BdpRevision", "v")
    .whereNode("v", (v) => v.resourceId.eq(id).and(v.change.eq("created")))
    .orderBy("v", "ordinal", "desc")
    .limit(1)
    .select(({ v }) => ({ revision: v.revision }))
    .execute();
  return began === undefined ? undefined : (
      compositeId((await scopeState(tx)).epoch, began.revision)
    );
}

// What ties an event to the Call behind it.
const correlationSchema = z
  .strictObject({
    cause: z.string(),
    callId: z.string(),
    causedBy: z.string().optional(),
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
      const origin = await supersede(tx, id, ordinal);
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

// Ends the revision an identity stands at, and answers with the ordinal of its
// first one.
async function supersede(
  tx: GraphTransaction,
  id: string,
  ordinal: number,
): Promise<number> {
  const prior = await headRow(tx, id);
  if (prior === undefined) return ordinal;
  await tx.nodes.BdpRevision.update(revisionNode(id, prior.revision), {
    supersededAt: ordinal,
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

// The live revisions current now, or at `through`, in the order their identities were
// created, which an edit leaves alone.
export async function headRows(
  tx: GraphTransaction,
  input: Readonly<{
    afterOrigin: number;
    through: number | undefined;
    limit: number;
  }>,
): Promise<ReadonlyArray<RevisionRow>> {
  const { afterOrigin, through, limit } = input;
  const rows = await tx
    .query()
    .from("BdpRevision", "r")
    .whereNode("r", (r) =>
      r.origin.gt(afterOrigin).and(r.change.neq("deleted")),
    )
    .whereNode("r", (r) =>
      through === undefined ?
        r.supersededAt.eq(NOT_SUPERSEDED)
      : r.ordinal.lte(through).and(r.supersededAt.gt(through)),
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

function eventOf(row: RevisionRow, epoch: Epoch): ChangeEvent {
  const resource = parseStored(row.representation);
  const parsed = parseJsonWith(row.correlation, correlationSchema);
  const correlation = requireDefined(
    parsed.ok ? parsed.value : undefined,
    "A stored correlation is invalid",
  );
  const envelope = {
    epoch,
    ordinal: row.ordinal,
    at: row.at,
    ...correlation,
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
  input: Readonly<{
    epoch: Epoch;
    after: number;
    through: number;
    limit: number;
  }>,
): Promise<ReadonlyArray<ChangeEvent>> {
  const revisions = await revisionRows(tx, input);
  const frames = await frameRows(tx, input);
  return [...revisions.map((row) => eventOf(row, input.epoch)), ...frames]
    .toSorted((left, right) => left.ordinal - right.ordinal)
    .slice(0, input.limit);
}
