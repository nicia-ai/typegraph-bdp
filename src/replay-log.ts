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
} from "./graph.ts";
import { parseJsonWith } from "./parsing.ts";
import { err, ok } from "./result.ts";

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

// A part stays well under the 2 MB a Durable Object row can hold, even when
// every character needs escaping.
const PART_LENGTH = 250_000;
const DAY_MS = 24 * 60 * 60 * 1000;
// The protocol asks for seven days. One more covers clocks that disagree.
export const REPLAY_RETENTION_MS = 8 * DAY_MS;
const EXPIRY_BATCH = 20;

const replayNode = (key: string) => asNodeId<typeof Replay>(key);

async function savedCall(
  tx: ReplayTransaction,
  key: string,
): ReturnType<ReplayLog["saved"]> {
  const node = await tx.nodes.BdpReplay.getById(replayNode(key));
  if (node === undefined) return undefined;
  const record = nodeProps(replayProps, node);
  const contract = parseJsonWith(record.contract, callContractSchema);
  if (!contract.ok) return undefined;
  return {
    fingerprint: record.fingerprint,
    contract: contract.value,
    reply: async () => {
      const parts = (
        await tx.nodes.BdpReplayPart.find({
          where: (row) => row.replayKey.eq(key),
        })
      )
        .map((part) => nodeProps(replayPartProps, part))
        .toSorted((left, right) => left.index - right.index);
      const reply = parseJsonWith(
        parts.map(({ text }) => text).join(""),
        replySchema,
      );
      return parts.length === record.parts && reply.ok ?
          ok(reply.value)
        : err({ code: "committed-result-unavailable" });
    },
  };
}

async function saveCall(
  tx: ReplayTransaction,
  input: Parameters<ReplayLog["save"]>[0],
): Promise<void> {
  const { key, fingerprint, contract, reply, now } = input;
  await forgetExpired(tx, now);
  const text = JSON.stringify(reply);
  const parts = Math.ceil(text.length / PART_LENGTH);
  await tx.nodes.BdpReplay.create(
    {
      fingerprint,
      contract: JSON.stringify(contract),
      parts,
      acceptedAt: now,
    },
    { id: replayNode(key) },
  );
  for (let index = 0; index < parts; index++)
    await tx.nodes.BdpReplayPart.create(
      {
        replayKey: key,
        index,
        text: text.slice(index * PART_LENGTH, (index + 1) * PART_LENGTH),
      },
      { id: asNodeId<typeof ReplayPart>(compositeId(key, index)) },
    );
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
    for (let index = 0; index < parts; index++)
      await tx.nodes.BdpReplayPart.hardDelete(
        asNodeId<typeof ReplayPart>(compositeId(id, index)),
      );
    await tx.nodes.BdpReplay.hardDelete(id);
  }
}
