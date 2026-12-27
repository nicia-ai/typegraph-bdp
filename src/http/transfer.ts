import { createHash } from "node:crypto";

import {
  type Fault,
  HTTP_STATUS,
  LIMITS,
  PROTOCOL_VERSION,
} from "../contracts.ts";
import { idempotencyKeySchema } from "../contracts/calls.ts";
import {
  type ExportBegin,
  type ExportEnd,
  importPolicySchema,
} from "../contracts/transfer.ts";
import { readBackup } from "../domain/backup.ts";
import { invalid } from "../domain/fault.ts";
import { canonicalJson } from "../domain/json.ts";
import { ok, requireDefined, type Result } from "../result.ts";
import type { ExportSegment, ImportSegment } from "../store.ts";
import { readText } from "./body.ts";
import { type Answer, callerOf, type Exchange } from "./exchange.ts";
import { negotiate, requestFormat } from "./formats.ts";
import {
  IMPORT_KEY_HEADER,
  readMetadata,
  refuseImportKey,
} from "./metadata.ts";
import { readFlag, readPositive, readQuery } from "./query.ts";
import { nextLink, readCursor, unsupported } from "./reads.ts";
import {
  encodeJson,
  encodeLines,
  refuseConditional,
  serveStream,
  serveTransient,
} from "./responses.ts";
import { continuationUrl, scopeActionUrl } from "./route.ts";

// Backup and restore as one JSON Lines file.

// A segment is held in memory, because its link must precede its records.
const SEGMENT_MAXIMUM = LIMITS.resultMaximum;

export async function serveExport(exchange: Exchange): Promise<Answer> {
  const { scope, request, query, cause } = exchange;
  const { store, base } = scope;
  if (store.export === undefined) return unsupported("export");
  const named = readQuery(query, ["history", "limit", "after"]);
  if (!named.ok) return named;
  const history = readFlag("history", named.value.history);
  if (!history.ok) return history;
  const limit = readPositive("limit", named.value.limit);
  if (!limit.ok) return limit;
  const after = readCursor(named.value.after);
  if (!after.ok) return after;
  const unconditional = refuseConditional(request);
  if (!unconditional.ok) return unconditional;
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
            link: nextLink(exchange, {
              address: scopeActionUrl(base, "export"),
              after: closing.next,
            }),
          },
        }
      : { text: lines.join("") + encodeLines([endOf(closing.count)]) }),
    }),
  );
}

const openingOf = (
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
        cursor: opening.cursor,
        ...(opening.changes === undefined ?
          {}
        : {
            changeEpoch: opening.changes.epoch,
            changeOrdinal: opening.changes.ordinal,
          }),
        ...(history ? { history } : {}),
      },
    ];
const endOf = (count: number): ExportEnd => ({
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
  const { scope, request, query } = exchange;
  const { store, base } = scope;
  if (store.import === undefined) return unsupported("import");
  const media = readable(exchange);
  if (!media.ok) return media;
  const named = readQuery(query, ["dryRun", "conflict", "segmented"]);
  if (!named.ok) return named;
  const dryRun = readFlag("dryRun", named.value.dryRun);
  if (!dryRun.ok) return dryRun;
  const segmented = readFlag("segmented", named.value.segmented);
  if (!segmented.ok) return segmented;
  const policy = importPolicySchema.safeParse(named.value.conflict ?? "fail");
  if (!policy.success) return invalid("conflict must be fail, skip or replace");
  const options = { dryRun: dryRun.value, conflict: policy.data };
  if (segmented.value) {
    if (store.importSegment === undefined)
      return unsupported("segmented import");
    const key = idempotencyKeySchema.safeParse(
      request.headers.get(IMPORT_KEY_HEADER),
    );
    return key.success ?
        takeSegment(exchange, { kind: "first", key: key.data, options })
      : invalid(`A segmented import starts with one ${IMPORT_KEY_HEADER}`);
  }
  const unsegmented = refuseImportKey(request);
  if (!unsegmented.ok) return unsegmented;
  const text = await readText(request, LIMITS.importBodyBytes);
  if (!text.ok) return text;
  const backup = readBackup(text.value, "whole");
  if (!backup.ok) return backup;
  const report = await store.import({
    ...backup.value,
    ...options,
    home: base.href,
  });
  return report.ok ?
      ok(serveTransient({ format: "json", text: encodeJson(report.value) }))
    : report;
}

// `POST /-/imports/{token}`: the next lines of a file already begun.
export function continueImport(
  exchange: Exchange,
  step: string,
): Promise<Answer> | Answer {
  const media = readable(exchange);
  if (!media.ok) return media;
  const none = readQuery(exchange.query, []);
  return none.ok ? takeSegment(exchange, { kind: "next", step }) : none;
}

function readable({ request, preference }: Exchange): Result<unknown, Fault> {
  const media = requestFormat(request, ["jsonl"]);
  return media.ok ? negotiate(preference, { formats: ["json"] }) : media;
}

async function takeSegment(
  exchange: Exchange,
  at: ImportSegment["at"],
): Promise<Answer> {
  const { scope, request } = exchange;
  const { store, base } = scope;
  if (store.importSegment === undefined) return unsupported("segmented import");
  const metadata = readMetadata(request);
  if (!metadata.ok) return metadata;
  const text = await readText(request, LIMITS.importBodyBytes);
  if (!text.ok) return text;
  const caller = callerOf(exchange);
  const taken = await store.importSegment({
    at,
    home: base.href,
    text: text.value,
    context: createHash("sha256")
      .update(
        canonicalJson([PROTOCOL_VERSION, caller ?? null, metadata.value ?? {}]),
      )
      .digest("base64url"),
  });
  if (!taken.ok) return taken;
  const reply = taken.value;
  return ok(
    reply.kind === "report" ?
      serveTransient({ format: "json", text: encodeJson(reply.report) })
    : serveTransient({
        format: "json",
        status: HTTP_STATUS.ACCEPTED,
        text: encodeJson({
          receivedThrough: reply.receivedThrough,
          next: continuationUrl(base, "imports", reply.next).href,
        }),
      }),
  );
}
