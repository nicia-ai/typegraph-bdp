import type { PageCursor, PageLimit } from "../contracts.ts";
import { requireDefined } from "../result.ts";
import type { SnapshotPage } from "../store.ts";

// Rows are read one past the limit, so a further row means the page is not the last.
export function pageOf<T, R = T>(
  input: Readonly<{
    rows: ReadonlyArray<R>;
    limit: PageLimit;
    item: (row: R) => T;
    encode: (last: R) => PageCursor;
  }>,
): SnapshotPage<T> {
  const { rows, limit, item, encode } = input;
  if (rows.length <= limit) return { items: rows.map(item), head: true };
  const kept = rows.slice(0, limit);
  return {
    items: kept.map(item),
    head: false,
    cursor: encode(requireDefined(kept.at(-1), "A page has no last row")),
  };
}
