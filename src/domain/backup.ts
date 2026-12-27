import { z } from "zod";

import {
  type Fault,
  LIMITS,
  type Resource,
  resourceSchema,
} from "../contracts.ts";
import {
  type ExportBegin,
  exportBeginSchema,
  type ExportEnd,
  exportEndSchema,
} from "../contracts/transfer.ts";
import { parseJson } from "../parsing.ts";
import { err, ok, type Result } from "../result.ts";

// The framing of a backup file: one opening record, one line per resource
// state and a closing record that counts them.

export type Backup = Readonly<{
  history: boolean;
  records: ReadonlyArray<Resource>;
}>;

// Consecutive whole lines of one file. The file's own boundaries are present
// only where the segment holds them.
export type BackupSegment = Readonly<{
  opening?: ExportBegin;
  records: ReadonlyArray<Resource>;
  closing?: ExportEnd;
}>;

const malformed = (
  detail: string,
  offendingRecord?: number,
): Result<never, Fault> =>
  err({
    code: "malformed-request",
    detail,
    ...(offendingRecord === undefined ? {} : { offendingRecord }),
  });

// The records of a JSON Lines body. Every one of them ends in a line feed.
export function linesOf(text: string): Result<ReadonlyArray<string>, Fault> {
  if (text === "") return ok([]);
  if (!text.endsWith("\n"))
    return malformed("The last line does not end in a line feed");
  const lines = text.slice(0, -1).split("\n");
  const blank = lines.findIndex((line) => line.trim() === "");
  return blank < 0 ? ok(lines) : malformed(`Line ${blank + 1} is blank`);
}

const claimsToClose = (value: unknown): boolean =>
  z.looseObject({ kind: z.literal("export-end") }).safeParse(value).success;

// Reads the lines one request holds. `before` counts the records of the file
// that came ahead of them, none for the request that opens it.
export function readSegment(
  text: string,
  before: Readonly<{ position: number; records: number }>,
  maximum: number = LIMITS.importRecords,
): Result<BackupSegment, Fault> {
  const lines = linesOf(text);
  if (!lines.ok) return lines;
  let opening: ExportBegin | undefined;
  let closing: ExportEnd | undefined;
  const records: Resource[] = [];
  for (const [index, line] of lines.value.entries()) {
    const opens = before.position === 0 && index === 0;
    const at = before.records + records.length + 1;
    const value = parseJson(line);
    if (!value.ok)
      return malformed(
        `Line ${index + 1}: ${value.error.message}`,
        opens ? undefined : at,
      );
    if (closing !== undefined)
      return malformed("The file goes on past its export-end record");
    if (opens) {
      const first = exportBeginSchema.safeParse(value.value);
      if (!first.success)
        return malformed("The file does not begin with an export-begin record");
      opening = first.data;
      continue;
    }
    if (claimsToClose(value.value)) {
      const last = exportEndSchema.safeParse(value.value);
      if (!last.success)
        return malformed("The file does not end with an export-end record");
      closing = last.data;
      if (closing.count !== at - 1)
        return malformed(
          `The file counts ${closing.count} records and holds ${at - 1}`,
        );
      continue;
    }
    const record = resourceSchema.safeParse(value.value);
    if (!record.success)
      return malformed(
        `Record ${at} is not a resource: ${z.prettifyError(record.error)}`,
        at,
      );
    records.push(record.data);
    if (records.length > maximum)
      return err({
        code: "request-too-large",
        detail: `One request holds at most ${maximum} records`,
      });
  }
  if (before.position === 0 && opening === undefined)
    return malformed("The file does not begin with an export-begin record");
  return ok({
    records,
    ...(opening === undefined ? {} : { opening }),
    ...(closing === undefined ? {} : { closing }),
  });
}

// A file sent whole is one request. One joined from segments that were each
// checked as they came is bounded only as a transfer.
export function readBackup(
  text: string,
  sent: "whole" | "in-segments",
): Result<Backup, Fault> {
  const whole = readSegment(
    text,
    { position: 0, records: 0 },
    sent === "whole" ? LIMITS.importRecords : Number.POSITIVE_INFINITY,
  );
  if (!whole.ok) return whole;
  const { opening, records, closing } = whole.value;
  return closing === undefined ?
      malformed("The file does not end with an export-end record")
    : ok({ history: opening?.history === true, records });
}
