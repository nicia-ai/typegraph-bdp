import { isReservedId } from "../../domain/resource-id.ts";
import type { Installation } from "../../engine/installation.ts";
import type { CallTransaction, SettledCall } from "../../engine/run-call.ts";
import { VERSIONED } from "../../engine/workspace.ts";
import type { GraphTransaction } from "../../graph.ts";
import { replayLogOf } from "../../replay-log.ts";
import {
  appendCommits,
  appendFrame,
  everyLive,
  incarnationOf,
  originsOf,
  readHead,
  readRevision,
  referrersOf,
} from "./log.ts";
import {
  advanceScope,
  archivedRevisions,
  checkCatalog,
  scopeState,
} from "./state.ts";

// A Call over the scope log. Its frames, the revisions it commits and its
// saved reply are written together.

export const callTransactionOf = (
  tx: GraphTransaction,
  installation: Installation,
): CallTransaction => ({
  reader: {
    head: (id) => readHead(tx, id),
    revision: async (id, rev) =>
      isReservedId(id) ?
        (await archivedRevisions(tx, id)).find((item) => item.id.rev === rev)
      : readRevision(tx, { id, rev }),
    incarnation: (id) => incarnationOf(tx, id),
    referrers: (id) => referrersOf(tx, id),
    origins: () => originsOf(tx),
    live: () => everyLive(tx),
  },
  model: VERSIONED,
  replays: replayLogOf(tx),
  wasInstalled: async (id) => (await archivedRevisions(tx, id)).length > 0,
  admit: async () => checkCatalog(await scopeState(tx), installation),
  record: (call) => recordCall(tx, installation, call),
});

async function recordCall(
  tx: GraphTransaction,
  { catalog }: Installation,
  call: SettledCall,
): Promise<void> {
  const { at, correlation, commit, outcome, outputFormat } = call;
  const { epoch, ordinal } = await scopeState(tx);
  const entered = ordinal + 1;
  await appendFrame(tx, {
    epoch,
    ordinal: entered,
    at,
    ...correlation,
    kind: "call-enter",
    outputFormat,
    operation: { id: call.operation },
  });
  const last = await appendCommits(tx, {
    catalog,
    commits: commit === undefined ? [] : [commit],
    from: entered,
    at,
    correlation,
  });
  await appendFrame(tx, {
    epoch,
    ordinal: last + 1,
    at,
    ...correlation,
    kind: "call-leave",
    ...(outcome.kind !== "success" ? { outputFormat: "json", outcome }
      // A streamed success leaves its items out of the record.
    : outputFormat === "jsonl" || outputFormat === "sse" ?
      {
        outputFormat,
        streamed: true,
        outcome: { kind: "success", value: null },
      }
    : { outputFormat, outcome }),
  });
  await advanceScope(tx, last + 1);
}
