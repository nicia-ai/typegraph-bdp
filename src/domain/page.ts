import { type Fault, LIMITS } from "../contracts.ts";
import { err, ok, requireDefined, type Result } from "../result.ts";
import type { Page } from "../store.ts";

export function pageLimit(limit: number | undefined): Result<number, Fault> {
  const count = limit ?? LIMITS.pageDefault;
  return (
      Number.isSafeInteger(count) && count > 0 && count <= LIMITS.pageMaximum
    ) ?
      ok(count)
    : err({
        code: "invalid-parameter",
        detail: `limit must be between 1 and ${String(LIMITS.pageMaximum)}`,
      });
}

// Rows are read one past the limit, so a further row means the page is not the last.
export function pageOf<T, R = T>(
  input: Readonly<{
    rows: ReadonlyArray<R>;
    limit: number;
    item: (row: R) => T;
    encode: (last: R) => string;
  }>,
): Page<T> {
  const { rows, limit, item, encode } = input;
  if (rows.length <= limit) return { items: rows.map(item), head: true };
  const kept = rows.slice(0, limit);
  return {
    items: kept.map(item),
    head: false,
    cursor: encode(requireDefined(kept.at(-1), "A page has no last row")),
  };
}
