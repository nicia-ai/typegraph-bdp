import type { Installation } from "../../engine/installation.ts";
import type { CallTransaction, SettledCall } from "../../engine/run-call.ts";
import { VERSIONED } from "../../engine/workspace.ts";
import type { GraphTransaction } from "../../graph.ts";
import { replayLogOf } from "../../replay-log.ts";
import {
  appendCommits,
  appendFrame,
  everyLive,
  originsOf,
  readHead,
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
  const { at, correlation, commit, outcome, streamed } = call;
  const entered = (await scopeState(tx)).ordinal + 1;
  await appendFrame(tx, {
    ordinal: entered,
    at,
    ...correlation,
    kind: "call-enter",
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
    ordinal: last + 1,
    at,
    ...correlation,
    kind: "call-leave",
    ...(streamed ?
      { streamed, outcome: { kind: "success", value: null } }
    : { outcome }),
  });
  await advanceScope(tx, last + 1);
}
