import { DatabaseSync } from "node:sqlite";

import { z } from "zod";

import { replySchema } from "../../contracts/calls.ts";
import { callContractSchema } from "../../engine/call.ts";
import { AppError, guardLocal } from "../../errors.ts";
import { parseJsonWith } from "../../parsing.ts";
import { REPLAY_RETENTION_MS } from "../../replay-log.ts";
import type { Result } from "../../result.ts";
import type { ReplyLog } from "./replies.ts";

// The reply log in a SQLite file of the gateway's own. One statement makes each
// transition, so gateways that share the file claim a key once. A key belongs
// to its Brain, whichever address or Brain key reached it.

const SCHEMA = `
CREATE TABLE IF NOT EXISTS keyed_call (
  brain TEXT NOT NULL,
  key TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  contract TEXT NOT NULL,
  reply TEXT,
  accepted_at INTEGER NOT NULL,
  PRIMARY KEY (brain, key)
) STRICT, WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS keyed_call_age ON keyed_call (accepted_at);`;
const BUSY_TIMEOUT_MS = 5000;

const rowSchema = z
  .object({
    fingerprint: z.string(),
    contract: z.string(),
    reply: z.string().nullable(),
  })
  .readonly();

function stored<T>(parsed: Result<T, string>): T {
  if (parsed.ok) return parsed.value;
  throw new AppError(
    "internal",
    `A saved reply is unreadable: ${parsed.error}`,
  );
}

const guarded = <T>(run: () => T): Promise<T> =>
  guardLocal("Nicia reply log", () => Promise.resolve().then(run));

export async function openSqliteReplies(
  options: Readonly<{ path: string; brainId: string }>,
): Promise<ReplyLog & Readonly<{ close: () => Promise<void> }>> {
  const { path, brainId } = options;
  const database = await guarded(() => {
    const opened = new DatabaseSync(path, { timeout: BUSY_TIMEOUT_MS });
    // A claim has to outlive a crash of the machine, not only of the process.
    opened.exec(
      `PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; ${SCHEMA}`,
    );
    return opened;
  });
  return {
    read: (key) =>
      guarded(() => {
        const row = database
          .prepare(
            "SELECT fingerprint, contract, reply FROM keyed_call WHERE brain = ? AND key = ?",
          )
          .get(brainId, key);
        if (row === undefined) return undefined;
        const { fingerprint, contract, reply } = rowSchema.parse(row);
        return {
          fingerprint,
          contract: stored(parseJsonWith(contract, callContractSchema)),
          ...(reply === null ?
            {}
          : { reply: stored(parseJsonWith(reply, replySchema)) }),
        };
      }),
    claim: ({ key, fingerprint, contract, now }) =>
      guarded(() => {
        database
          .prepare("DELETE FROM keyed_call WHERE accepted_at < ?")
          .run(now - REPLAY_RETENTION_MS);
        const { changes } = database
          .prepare(
            `INSERT INTO keyed_call (brain, key, fingerprint, contract, accepted_at)
             VALUES (?, ?, ?, ?, ?) ON CONFLICT (brain, key) DO NOTHING`,
          )
          .run(brainId, key, fingerprint, JSON.stringify(contract), now);
        return changes === 1 ? "claimed" : "taken";
      }),
    settle: (key, reply) =>
      guarded(() => {
        const { changes } = database
          .prepare(
            "UPDATE keyed_call SET reply = ? WHERE brain = ? AND key = ?",
          )
          .run(JSON.stringify(reply), brainId, key);
        if (changes !== 1)
          throw new AppError("internal", "A reply was settled for no claim");
      }),
    release: (key) =>
      guarded(() => {
        database
          .prepare(
            "DELETE FROM keyed_call WHERE brain = ? AND key = ? AND reply IS NULL",
          )
          .run(brainId, key);
      }),
    close: () =>
      guarded(() => {
        database.close();
      }),
  };
}
