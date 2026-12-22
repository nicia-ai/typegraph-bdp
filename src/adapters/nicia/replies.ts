import type { Fault } from "../../contracts.ts";
import type { Reply } from "../../contracts/calls.ts";
import type { CallContract } from "../../engine/call.ts";
import type { CallTransaction, ReplayLog } from "../../engine/run-call.ts";
import { err, ok, type Result } from "../../result.ts";

// What each idempotency key was bound to. A Brain commits a write on its own,
// not in a transaction with this log, so a key is claimed before its Call can
// write and settled with the reply after. A claim that is never settled is a
// Call whose effect nobody can vouch for: it answers that, and never runs again.

type KeyedCall = Readonly<{
  fingerprint: string;
  contract: CallContract;
  // Absent while the key is only claimed.
  reply?: Reply;
}>;

export type ReplyLog = Readonly<{
  read: (key: string) => Promise<KeyedCall | undefined>;
  // Binds a free key, or answers that it is taken. Atomic across every process
  // that shares the log.
  claim: (
    input: Readonly<{
      key: string;
      fingerprint: string;
      contract: CallContract;
      now: number;
    }>,
  ) => Promise<"claimed" | "taken">;
  settle: (key: string, reply: Reply) => Promise<void>;
  // Frees a key whose Call is known to have written nothing.
  release: (key: string) => Promise<void>;
}>;

const inDoubt: Fault = {
  code: "temporarily-unavailable",
  detail:
    "A Call with this key is running, or was cut off before its outcome was known",
};

// The replies as a Call that owns no key reads them.
export const savedReplies = (log: ReplyLog): ReplayLog => ({
  saved: async (key) => {
    const known = await log.read(key);
    if (known === undefined) return undefined;
    const { reply, ...bound } = known;
    return {
      ...bound,
      reply: () =>
        Promise.resolve(reply === undefined ? err(inDoubt) : ok(reply)),
    };
  },
  save: ({ key, reply }) => log.settle(key, reply),
});

type KeyClaim = Readonly<{
  members: Pick<CallTransaction, "replays" | "admit">;
  // Ends a Call that threw. `written` says whether it may have reached a write.
  abandon: (input: Readonly<{ written: boolean }>) => Promise<void>;
}>;

// One keyed Call's hold on its key, across the attempts it takes.
export function claimKey(
  log: ReplyLog,
  binding: Parameters<ReplyLog["claim"]>[0],
): KeyClaim {
  const { key } = binding;
  const { saved, save } = savedReplies(log);
  let owned = false;
  return {
    members: {
      replays: {
        saved: (name) => (owned ? Promise.resolve(undefined) : saved(name)),
        save,
      },
      admit: async (): Promise<Result<unknown, Fault>> => {
        if (owned) return ok(undefined);
        owned = (await log.claim(binding)) === "claimed";
        return owned ? ok(undefined) : err(inDoubt);
      },
    },
    abandon: async ({ written }) => {
      if (owned && !written) await log.release(key);
    },
  };
}
