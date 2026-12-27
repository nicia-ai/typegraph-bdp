import { createHash } from "node:crypto";

import { asNodeId } from "@nicia-ai/typegraph";

import { type Fault, LIMITS } from "../../contracts.ts";
import { readBackup, readSegment } from "../../domain/backup.ts";
import {
  firstStep,
  type ImportStep,
  importStepSchema,
  planSegment,
  type SegmentReply,
  settleStep,
} from "../../domain/import-transfer.ts";
import { toJson } from "../../domain/json.ts";
import type { Installation } from "../../engine/installation.ts";
import type { CallHooks } from "../../engine/run-call.ts";
import {
  compositeId,
  type GraphTransaction,
  type ImportPart,
  importPartProps,
  type ImportStepNode,
  importStepProps,
  nodeProps,
  textParts,
} from "../../graph.ts";
import { parseJsonWith } from "../../parsing.ts";
import { err, ok, requireDefined, type Result } from "../../result.ts";
import type { ImportSegment } from "../../store.ts";
import { runImport } from "./transfer.ts";

// Keeps a segmented import in the graph it imports into, so a step settles in
// the transaction that holds its effects and a restart loses neither. Nothing
// of the file is published before its last segment arrives.

// How long an issued step can still be answered, and a settled one repeated.
export const TRANSFER_LIFETIME_SECONDS = 24 * 60 * 60;
const LIFETIME_MS = TRANSFER_LIFETIME_SECONDS * 1000;
// How long after that a step is remembered as one that has expired.
const REMEMBERED_MS = 30 * LIFETIME_MS;
const EXPIRY_BATCH = 50;

const stepNode = (address: string) => asNodeId<typeof ImportStepNode>(address);
const addressOf = ({ at }: ImportSegment): string =>
  at.kind === "first" ?
    compositeId("key", at.key)
  : compositeId("next", at.step);

export async function acceptSegment(
  tx: GraphTransaction,
  input: Readonly<{
    installation: Installation;
    hooks: CallHooks;
    segment: ImportSegment;
  }>,
): Promise<Result<SegmentReply, Fault>> {
  const { installation, hooks, segment } = input;
  const { at, text, context } = segment;
  const now = hooks.clock().getTime();
  await expireSteps(tx, now);
  const address = addressOf(segment);
  const digest = createHash("sha256").update(text).digest("hex");
  const known =
    (await readStep(tx, { address, now })) ??
    (at.kind === "first" ?
      firstStep({ transfer: hooks.mint(), context, ...at.options })
    : undefined);
  const planned = planSegment(known, {
    digest,
    context,
    ...(at.kind === "first" ? { options: at.options } : {}),
  });
  if (!planned.ok) return planned;
  if (planned.value.kind === "replay") return ok(planned.value.reply);
  const { step } = planned.value;
  const { transfer, dryRun, conflict } = step.of;
  const read = readSegment(text, step);
  if (!read.ok) return read;
  const { records, closing } = read.value;
  const bytes = Buffer.byteLength(text);
  if (step.bytes + bytes > LIMITS.importTransferBytes)
    return err({
      code: "limit-exceeded",
      detail: `A segmented import holds at most ${LIMITS.importTransferBytes} bytes`,
    });
  if (closing === undefined && records.length === 0)
    return err({
      code: "malformed-request",
      detail: "Only the last segment can hold no resource record",
    });
  const expiresAt = now + LIFETIME_MS;
  let reply: SegmentReply;
  if (closing === undefined) {
    await keepParts(tx, { transfer, position: step.position, text });
    reply = {
      kind: "progress",
      receivedThrough: step.records + records.length,
      next: hooks.mint(),
    };
  } else {
    const backup = readBackup(
      (await readParts(tx, transfer)) + text,
      "in-segments",
    );
    if (!backup.ok) return backup;
    const report = await runImport(tx, {
      installation,
      hooks,
      request: {
        ...backup.value,
        dryRun,
        conflict,
        ...(segment.home === undefined ? {} : { home: segment.home }),
      },
    });
    if (!report.ok) return report;
    await dropParts(tx, transfer);
    reply = { kind: "report", report: report.value };
  }
  const { settled, issued } = settleStep(step, {
    digest,
    bytes,
    records: records.length,
    reply,
  });
  await writeStep(tx, { address, step: settled, expiresAt });
  if (issued !== undefined && reply.kind === "progress")
    await writeStep(tx, {
      address: compositeId("next", reply.next),
      step: issued,
      expiresAt,
    });
  return ok(reply);
}

// A step past its time has expired, whether or not a batch has reached it.
async function readStep(
  tx: GraphTransaction,
  { address, now }: Readonly<{ address: string; now: number }>,
): Promise<ImportStep | undefined> {
  const node = await tx.nodes.BdpImportStep.getById(stepNode(address));
  if (node === undefined) return undefined;
  const { state, expiresAt } = nodeProps(importStepProps, node);
  return expiresAt <= now ? { phase: "expired" } : parseStep(state);
}

function parseStep(state: string): ImportStep {
  const step = parseJsonWith(state, importStepSchema);
  return requireDefined(
    step.ok ? step.value : undefined,
    "A stored import step is invalid",
  );
}

async function writeStep(
  tx: GraphTransaction,
  input: Readonly<{ address: string; step: ImportStep; expiresAt: number }>,
): Promise<void> {
  const { address, step, expiresAt } = input;
  await tx.nodes.BdpImportStep.upsertById(stepNode(address), {
    state: JSON.stringify(toJson(step)),
    expiresAt,
  });
}

// Abandons the transfers nobody continued in time, and forgets the steps that
// have been expired for long.
async function expireSteps(tx: GraphTransaction, now: number): Promise<void> {
  const due = await tx.nodes.BdpImportStep.find({
    where: (row) => row.expiresAt.lte(now),
    limit: EXPIRY_BATCH,
  });
  for (const { id, state } of due) {
    const step = parseStep(state);
    if (step.phase === "expired") {
      await tx.nodes.BdpImportStep.hardDelete(id);
      continue;
    }
    if (step.phase === "issued") await dropParts(tx, step.of.transfer);
    await writeStep(tx, {
      address: id,
      step: { phase: "expired" },
      expiresAt: now + REMEMBERED_MS,
    });
  }
}

const partsOf = async (tx: GraphTransaction, transfer: string) =>
  (
    await tx.nodes.BdpImportPart.find({
      where: (row) => row.transfer.eq(transfer),
    })
  ).map((node) => ({ id: node.id, ...nodeProps(importPartProps, node) }));

async function keepParts(
  tx: GraphTransaction,
  input: Readonly<{ transfer: string; position: number; text: string }>,
): Promise<void> {
  const { transfer, position, text } = input;
  for (const [index, part] of textParts(text).entries())
    await tx.nodes.BdpImportPart.create(
      { transfer, position, index, text: part },
      {
        id: asNodeId<typeof ImportPart>(compositeId(transfer, position, index)),
      },
    );
}

const readParts = async (
  tx: GraphTransaction,
  transfer: string,
): Promise<string> =>
  (await partsOf(tx, transfer))
    .toSorted((left, right) =>
      left.position === right.position ?
        left.index - right.index
      : left.position - right.position,
    )
    .map(({ text }) => text)
    .join("");

async function dropParts(
  tx: GraphTransaction,
  transfer: string,
): Promise<void> {
  for (const { id } of await partsOf(tx, transfer))
    await tx.nodes.BdpImportPart.hardDelete(id);
}
