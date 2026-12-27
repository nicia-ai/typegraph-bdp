import { asNodeId } from "@nicia-ai/typegraph";

import { replySchema } from "./contracts/calls.ts";
import { callContractSchema } from "./engine/call.ts";
import type { ReplayLog } from "./engine/run-call.ts";
import {
  compositeId,
  type GraphTransaction,
  nodeProps,
  type Replay,
  type ReplayPart,
  replayPartProps,
  replayProps,
  textParts,
} from "./graph.ts";
import { parseJsonWith } from "./parsing.ts";
import { ok, requireDefined } from "./result.ts";

// Saved replies in the two node kinds src/graph.ts defines for them, in this
// provider's own graph or in one a user exposes. A record commits with its
// Call's effects, so a key either replays or never ran.

// The part of a transaction that reaches those two kinds.
export type ReplayTransaction = Readonly<{
  nodes: Pick<GraphTransaction["nodes"], "BdpReplay" | "BdpReplayPart">;
}>;

export const replayLogOf = (tx: ReplayTransaction): ReplayLog => ({
  saved: (key) => savedCall(tx, key),
  save: (input) => saveCall(tx, input),
});

const DAY_MS = 24 * 60 * 60 * 1000;
// The protocol asks for seven days. One more covers clocks that disagree.
export const REPLAY_RETENTION_MS = 8 * DAY_MS;
const EXPIRY_BATCH = 20;

const replayNode = (key: string) => asNodeId<typeof Replay>(key);
const partNode = (key: string, index: number) =>
  asNodeId<typeof ReplayPart>(compositeId(key, index));
const partNodes = (key: string, count: number) =>
  Array.from({ length: count }, (_, index) => partNode(key, index));

async function savedCall(
  tx: ReplayTransaction,
  key: string,
): ReturnType<ReplayLog["saved"]> {
  const node = await tx.nodes.BdpReplay.getById(replayNode(key));
  if (node === undefined) return undefined;
  const record = nodeProps(replayProps, node);
  const contract = parseJsonWith(record.contract, callContractSchema);
  return {
    fingerprint: record.fingerprint,
    contract: readable(contract.ok ? contract.value : undefined),
    reply: async () => {
      const parts = await tx.nodes.BdpReplayPart.getByIds(
        partNodes(key, record.parts),
      );
      const reply = parseJsonWith(
        parts
          .map((part) => nodeProps(replayPartProps, readable(part)).text)
          .join(""),
        replySchema,
      );
      return ok(readable(reply.ok ? reply.value : undefined));
    },
  };
}

const readable = <T>(value: T | undefined): T =>
  requireDefined(value, "A saved reply is unreadable");

async function saveCall(
  tx: ReplayTransaction,
  input: Parameters<ReplayLog["save"]>[0],
): Promise<void> {
  const { key, fingerprint, contract, reply, now } = input;
  await forgetExpired(tx, now);
  const parts = textParts(JSON.stringify(reply));
  await tx.nodes.BdpReplay.create(
    {
      fingerprint,
      contract: JSON.stringify(contract),
      parts: parts.length,
      acceptedAt: now,
    },
    { id: replayNode(key) },
  );
  for (const [index, text] of parts.entries())
    await tx.nodes.BdpReplayPart.create({ text }, { id: partNode(key, index) });
}

async function forgetExpired(
  tx: ReplayTransaction,
  now: number,
): Promise<void> {
  const expired = await tx.nodes.BdpReplay.find({
    where: (row) => row.acceptedAt.lt(now - REPLAY_RETENTION_MS),
    limit: EXPIRY_BATCH,
  });
  for (const { id, parts } of expired) {
    for (const part of partNodes(id, parts))
      await tx.nodes.BdpReplayPart.hardDelete(part);
    await tx.nodes.BdpReplay.hardDelete(id);
  }
}
