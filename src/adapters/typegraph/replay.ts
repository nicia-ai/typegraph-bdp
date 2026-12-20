import { asNodeId } from "@nicia-ai/typegraph";

import type { Fault } from "../../contracts.ts";
import {
  type IdempotencyKey,
  type Reply,
  replySchema,
} from "../../contracts/calls.ts";
import { type CallContract, callContractSchema } from "../../engine/call.ts";
import {
  compositeId,
  type GraphTransaction,
  nodeProps,
  type Replay,
  type ReplayPart,
  replayPartProps,
  replayProps,
} from "../../graph.ts";
import { parseJsonWith } from "../../parsing.ts";
import { err, ok, type Result } from "../../result.ts";

// What each accepted key was bound to, and the one reply it earned. The record
// commits with the Call's effects, so a key either replays or never ran.

// A part stays well under the 2 MB a Durable Object row can hold, even when
// every character needs escaping.
const PART_LENGTH = 250_000;
const DAY_MS = 24 * 60 * 60 * 1000;
// The protocol asks for seven days. One more covers clocks that disagree.
export const REPLAY_RETENTION_MS = 8 * DAY_MS;
const EXPIRY_BATCH = 20;

const replayNode = (key: string) => asNodeId<typeof Replay>(key);

export type SavedCall = Readonly<{
  fingerprint: string;
  contract: CallContract;
  // A fault when the complete reply can no longer be read back.
  reply: () => Promise<Result<Reply, Fault>>;
}>;

export async function savedCall(
  tx: GraphTransaction,
  key: string,
): Promise<SavedCall | undefined> {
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

export async function saveCall(
  tx: GraphTransaction,
  input: Readonly<{
    key: IdempotencyKey;
    fingerprint: string;
    contract: CallContract;
    reply: Reply;
    now: number;
  }>,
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

async function forgetExpired(tx: GraphTransaction, now: number): Promise<void> {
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
