import { setTimeout as wait } from "node:timers/promises";

import type { Transact } from "../../engine/run-call.ts";
import { AppError, guardLocal, guardUpstream } from "../../errors.ts";
import type {
  GraphStore,
  GraphTransaction,
  TransactionOptions,
} from "./port.ts";

// Transactions over a graph its application also writes to.

const RETRY_LIMIT = 30;
const BACKOFF_MAX_MS = 100;

// Serializable, so what a write tested still holds when it commits, whoever
// else writes. An embedded engine admits one writer at a time anyway.
const OPTIONS: Readonly<
  Record<TransactionOptions["accessMode"], TransactionOptions>
> = {
  read_only: { accessMode: "read_only", isolationLevel: "repeatable_read" },
  read_write: { accessMode: "read_write", isolationLevel: "serializable" },
};

// PostgreSQL's serialization failure, deadlock and lost insert race, each of
// which a fresh attempt sees the winner of.
const CONFLICTS: ReadonlySet<string> = new Set(["40001", "40P01", "23505"]);
const BUSY = "SQLITE_BUSY";

function* causesOf(error: unknown): Generator<Error> {
  for (let cause = error; cause instanceof Error; cause = cause.cause)
    yield cause;
}

const lostToAnother = (error: unknown): boolean =>
  [...causesOf(error)].some(
    (cause) =>
      "code" in cause &&
      typeof cause.code === "string" &&
      (CONFLICTS.has(cause.code) || cause.code.startsWith(BUSY)),
  );

// Thrown inside a transaction to roll it back, and never seen outside.
class UndoneError extends AppError {
  constructor() {
    super("internal", "The transaction was undone");
    this.name = "UndoneError";
  }
}

export function transactionsOf(
  store: GraphStore,
  engine: "embedded" | "server",
): Transact<GraphTransaction> {
  const guard = engine === "server" ? guardUpstream : guardLocal;
  return async <T extends Readonly<{ undo: boolean }>>(
    mode: TransactionOptions["accessMode"],
    run: (tx: GraphTransaction) => Promise<T>,
  ): Promise<T> =>
    guard("TypeGraph graph", async () => {
      for (let attempt = 0; ; attempt += 1) {
        const results: T[] = [];
        try {
          return await store.transaction(async (tx) => {
            const result = await run(tx);
            if (!result.undo) return result;
            results.push(result);
            throw new UndoneError();
          }, OPTIONS[mode]);
        } catch (error) {
          const [undone] = results;
          if (
            undone !== undefined &&
            [...causesOf(error)].some((cause) => cause instanceof UndoneError)
          )
            return undone;
          if (attempt >= RETRY_LIMIT || !lostToAnother(error)) throw error;
          await wait(Math.min(5 * 2 ** attempt, BACKOFF_MAX_MS));
        }
      }
    });
}
