import type { Fault, JsonValue } from "../contracts.ts";
import type { BeadSchema } from "../contracts/model.ts";
import { err, ok, type Result } from "../result.ts";

// Results held in memory while a reader pages through them, for a scope that
// can neither read its past again nor save a reply. One that is let go, or lost
// with the process, ends its walk rather than restarting it.

export type Snapshot = Readonly<{
  title: string;
  element: BeadSchema;
  items: ReadonlyArray<JsonValue>;
}>;
export type Snapshots = Readonly<{
  keep: (snapshot: Snapshot) => Result<string, Fault>;
  find: (id: string) => Snapshot | undefined;
}>;

const LIFETIME_MS = 15 * 60 * 1000;
const MAXIMUM_WALKS = 64;
const MAXIMUM_ITEMS = 100_000;

export function openSnapshots(
  clock: () => number = () => Date.now(),
): Snapshots {
  // In the order they were taken, which is the order they expire in.
  const held = new Map<string, Snapshot & Readonly<{ expiresAt: number }>>();
  const expire = (): void => {
    const now = clock();
    for (const [id, { expiresAt }] of held) {
      if (expiresAt > now) return;
      held.delete(id);
    }
  };
  const count = (): number =>
    [...held.values()].reduce((sum, { items }) => sum + items.length, 0);
  return {
    keep(snapshot) {
      expire();
      if (snapshot.items.length > MAXIMUM_ITEMS)
        return err({
          code: "limit-exceeded",
          detail: `This scope pages through at most ${MAXIMUM_ITEMS} items`,
        });
      for (const [oldest] of held) {
        if (
          held.size < MAXIMUM_WALKS &&
          count() + snapshot.items.length <= MAXIMUM_ITEMS
        )
          break;
        held.delete(oldest);
      }
      const id = crypto.randomUUID();
      held.set(id, { ...snapshot, expiresAt: clock() + LIFETIME_MS });
      return ok(id);
    },
    find(id) {
      expire();
      return held.get(id);
    },
  };
}
