import type { PageCursor, PageLimit } from "../contracts.ts";
import { requireDefined } from "../result.ts";
import type { SnapshotPage } from "../store.ts";

// Rows are read one past the limit, so a further row means the page is not the
// last. `origin` reads the same snapshot from its first row.
export function pageOf<T, R = T>(
  input: Readonly<{
    rows: ReadonlyArray<R>;
    limit: PageLimit;
    item: (row: R) => T;
    encode: (last: R) => PageCursor;
    origin: PageCursor;
  }>,
): SnapshotPage<T> {
  const { rows, limit, item, encode, origin } = input;
  if (rows.length <= limit) return { items: rows.map(item), origin };
  const kept = rows.slice(0, limit);
  return {
    items: kept.map(item),
    origin,
    cursor: encode(requireDefined(kept.at(-1), "A page has no last row")),
  };
}
