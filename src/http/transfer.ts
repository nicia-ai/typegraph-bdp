import { LIMITS } from "../contracts.ts";
import {
  type ExportBegin,
  type ExportEnd,
  importPolicySchema,
} from "../contracts/transfer.ts";
import { readBackup } from "../domain/backup.ts";
import { parseJson } from "../parsing.ts";
import { ok, requireDefined } from "../result.ts";
import type { ExportSegment } from "../store.ts";
import { linesOf, readText } from "./body.ts";
import type { Answer, Exchange } from "./exchange.ts";
import { negotiate, requestFormat } from "./formats.ts";
import { invalid, malformed, readFlag, readLimit, readQuery } from "./query.ts";
import { nextLink, readCursor, unsupported } from "./reads.ts";
import {
  encodeJson,
  encodeLines,
  serveStream,
  serveTransient,
} from "./responses.ts";
import { scopeActionUrl } from "./route.ts";

// Backup and restore as one JSON Lines file.

// A segment is held in memory, because its link must precede its records.
const SEGMENT_MAXIMUM = LIMITS.resultMaximum;

export async function serveExport(exchange: Exchange): Promise<Answer> {
  const { scope, request, url, cause } = exchange;
  const { store, base } = scope;
  if (store.export === undefined) return unsupported("export");
  const query = readQuery(url, ["history", "limit", "after"]);
  if (!query.ok) return query;
  const history = readFlag("history", query.value.history);
  if (!history.ok) return history;
  const limit = readLimit(query.value.limit);
  if (!limit.ok) return limit;
  const after = readCursor(query.value.after);
  if (!after.ok) return after;
  const format = negotiate(request, ["jsonl"]);
  if (!format.ok) return format;
  const opened = await store.export({
    history: history.value,
    ...(limit.value === undefined ?
      {}
    : { limit: Math.min(limit.value, SEGMENT_MAXIMUM) }),
    ...(after.value === undefined ? {} : { after: after.value }),
  });
  if (!opened.ok) return opened;
  const segment = opened.value;
  const opening = encodeLines(openingOf(segment, base, history.value));
  if (limit.value === undefined)
    return ok(
      serveStream({
        format: "jsonl",
        chunks: wholeFile(segment, opening),
        reportFault: (error) => {
          scope.reportFault({ error, cause });
        },
      }),
    );
  const lines = [opening];
  for await (const records of segment.records) lines.push(encodeLines(records));
  const closing = segment.closing();
  return ok(
    serveTransient({
      format: "jsonl",
      ...("next" in closing ?
        {
          text: lines.join(""),
          headers: {
            link: nextLink(scopeActionUrl(base, "export"), {
              history: query.value.history,
              limit: query.value.limit,
              after: closing.next,
            }),
          },
        }
      : { text: lines.join("") + encodeLines([endOf(closing.count)]) }),
    }),
  );
}

export const openingOf = (
  { opening }: ExportSegment,
  base: URL,
  history: boolean,
): ReadonlyArray<ExportBegin> =>
  opening === undefined ?
    []
  : [
      {
        kind: "export-begin",
        scope: base.href,
        ...opening,
        ...(history ? { history } : {}),
      },
    ];
export const endOf = (count: number): ExportEnd => ({
  kind: "export-end",
  count,
});

async function* wholeFile(
  { records, closing }: ExportSegment,
  opening: string,
): AsyncGenerator<string, void> {
  yield opening;
  for await (const batch of records) yield encodeLines(batch);
  const end = closing();
  yield encodeLines([
    endOf(
      requireDefined(
        "count" in end ? end.count : undefined,
        "An unlimited export left records behind",
      ),
    ),
  ]);
}

export async function serveImport(exchange: Exchange): Promise<Answer> {
  const { scope, request, url } = exchange;
  const { store } = scope;
  if (store.import === undefined) return unsupported("import");
  const media = requestFormat(request, ["jsonl"]);
  if (!media.ok) return media;
  const query = readQuery(url, ["dryRun", "conflict"]);
  if (!query.ok) return query;
  const dryRun = readFlag("dryRun", query.value.dryRun);
  if (!dryRun.ok) return dryRun;
  const policy = importPolicySchema.safeParse(query.value.conflict ?? "fail");
  if (!policy.success) return invalid("conflict must be fail, skip or replace");
  const format = negotiate(request, ["json"]);
  if (!format.ok) return format;
  const text = await readText(request, LIMITS.importBodyBytes);
  if (!text.ok) return text;
  const lines = linesOf(text.value);
  if (!lines.ok) return lines;
  const values: unknown[] = [];
  for (const [index, line] of lines.value.entries()) {
    const value = parseJson(line);
    if (!value.ok)
      return malformed(`Line ${index + 1}: ${value.error.message}`);
    values.push(value.value);
  }
  const backup = readBackup(values);
  if (!backup.ok) return malformed(backup.error);
  const report = await store.import({
    ...backup.value,
    dryRun: dryRun.value,
    conflict: policy.data,
  });
  return report.ok ?
      ok(serveTransient({ format: "json", text: encodeJson(report.value) }))
    : report;
}
