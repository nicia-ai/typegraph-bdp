import { z } from "zod";

import { type Resource, resourceSchema } from "../contracts.ts";
import { exportBeginSchema, exportEndSchema } from "../contracts/transfer.ts";
import { err, ok, type Result } from "../result.ts";

// The framing of a backup file: one opening record, one line per resource
// state and a closing record that counts them.

export type Backup = Readonly<{
  history: boolean;
  records: ReadonlyArray<Resource>;
}>;

export function readBackup(
  lines: ReadonlyArray<unknown>,
): Result<Backup, string> {
  const opening = exportBeginSchema.safeParse(lines[0]);
  if (!opening.success)
    return err("The file does not begin with an export-begin record");
  const closing = exportEndSchema.safeParse(lines.at(-1));
  if (lines.length < 2 || !closing.success)
    return err("The file does not end with an export-end record");
  const interior = lines.slice(1, -1);
  if (closing.data.count !== interior.length)
    return err(
      `The file counts ${closing.data.count} records and holds ${interior.length}`,
    );
  const records: Resource[] = [];
  for (const [index, line] of interior.entries()) {
    const record = resourceSchema.safeParse(line);
    if (!record.success)
      return err(
        `Record ${index + 1} is not a resource: ${z.prettifyError(record.error)}`,
      );
    records.push(record.data);
  }
  return ok({ history: opening.data.history === true, records });
}
