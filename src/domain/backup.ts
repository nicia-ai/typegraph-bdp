import { z } from "zod";

import {
  type Fault,
  isLive,
  LIMITS,
  type Resource,
  resourceSchema,
} from "../contracts.ts";
import {
  type DataRequirement,
  type ExportEnd,
  exportEndSchema,
  type ExportOpening,
  exportOpeningSchema,
} from "../contracts/transfer.ts";
import { parseJson } from "../parsing.ts";
import { err, ok, type Result } from "../result.ts";
import { invalid } from "./fault.ts";

// The framing of a backup file: one opening record, one line per resource
// state and a closing record that counts them.

// Which of a scope's resources a file holds: the current ones, with their
// history, or without the packages that define them.
export const EXPORT_MODES = ["current", "history", "data-only"] as const;
export type ExportMode = (typeof EXPORT_MODES)[number];
export type Backup = Readonly<{ records: ReadonlyArray<Resource> }> &
  (
    | Readonly<{ mode: "current" | "history" }>
    | Readonly<{
        mode: "data-only";
        // The scope it was read from.
        source: string;
        requirements: ReadonlyArray<DataRequirement>;
      }>
  );

// Consecutive whole lines of one file. The file's own boundaries are present
// only where the segment holds them.
export type BackupSegment = Readonly<{
  mode: ExportMode;
  opening?: ExportOpening;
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

const claimsToBe = (kind: string, value: unknown): boolean =>
  z.looseObject({ kind: z.literal(kind) }).safeParse(value).success;

// An opening that names whole backups and nothing of the other mode is only
// badly framed. Any other that cannot be read names no mode there is.
const opensWhole = (value: unknown): boolean =>
  z
    .looseObject({
      kind: z.literal("export-begin"),
      requirements: z.undefined().optional(),
    })
    .safeParse(value).success;

const modeOf = (opening: ExportOpening): ExportMode =>
  opening.kind === "data-export-begin" ? "data-only"
  : opening.history === true ? "history"
  : "current";

// What a file held ahead of the lines being read, its mode once it has opened.
type Before = Readonly<{
  position: number;
  records: number;
  mode?: ExportMode | undefined;
}>;

// Reads the lines one request holds. The protocol calls bad framing an invalid
// parameter in a data-only file and a malformed request in any other.
export function readSegment(
  text: string,
  before: Before,
  maximum: number = LIMITS.importRecords,
): Result<BackupSegment, Fault> {
  const read = readLines(text, before, maximum);
  if (read.ok || read.error.code !== "malformed-request") return read;
  const dataOnly =
    before.position === 0 ? opensData(text) : before.mode === "data-only";
  return dataOnly ? err({ ...read.error, code: "invalid-parameter" }) : read;
}

function opensData(text: string): boolean {
  const first = parseJson(text.split("\n", 1).join(""));
  return first.ok && claimsToBe("data-export-begin", first.value);
}

function readLines(
  text: string,
  before: Before,
  maximum: number,
): Result<BackupSegment, Fault> {
  const lines = linesOf(text);
  if (!lines.ok) return lines;
  let opening: ExportOpening | undefined;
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
      const first = exportOpeningSchema.safeParse(value.value);
      if (!first.success)
        return (opensWhole(value.value) ? malformed : invalid)(
          `The file does not begin with an opening record: ${z.prettifyError(first.error)}`,
        );
      opening = first.data;
      continue;
    }
    if (claimsToBe("export-end", value.value)) {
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
  const mode = opening === undefined ? before.mode : modeOf(opening);
  if (mode === undefined)
    return malformed("The file does not begin with an export-begin record");
  if (closing === undefined && records.length === 0)
    return malformed("Only the last segment can hold no resource record");
  return ok({
    mode,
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
  if (closing === undefined)
    return err({
      code:
        whole.value.mode === "data-only" ?
          "invalid-parameter"
        : "malformed-request",
      detail: "The file does not end with an export-end record",
    });
  if (opening?.kind !== "data-export-begin")
    return ok({
      mode: opening?.history === true ? "history" : "current",
      records,
    });
  const past = records.findIndex(
    (record) => !isLive(record) || record.current === false,
  );
  return past < 0 ?
      ok({
        mode: "data-only",
        source: opening.scope,
        requirements: opening.requirements,
        records,
      })
    : invalid(
        `Record ${past + 1} is not current, and the file holds only data`,
      );
}
