import { z } from "zod";

import {
  type Fault,
  type PageCursor,
  pageCursorSchema,
} from "../../contracts.ts";
import { parseJsonWith } from "../../parsing.ts";
import { err, ok, type Result } from "../../result.ts";

// Unsigned: a cursor names where a read resumes, which a caller could ask for anyway.
const cursorSchema = z
  .strictObject({
    selection: z.string(),
    section: z.string(),
    after: z.string(),
  })
  .readonly();
export type Cursor = z.infer<typeof cursorSchema>;

export function encodeCursor(cursor: Cursor): PageCursor {
  return pageCursorSchema.parse(
    Buffer.from(JSON.stringify(cursor)).toString("base64url"),
  );
}

export function decodeCursor(
  input: Readonly<{ token: PageCursor; selection: string }>,
): Result<Cursor, Fault> {
  const { token, selection } = input;
  const parsed =
    /^[\w-]+$/u.test(token) ?
      parseJsonWith(
        Buffer.from(token, "base64url").toString("utf8"),
        cursorSchema,
      )
    : undefined;
  if (parsed?.ok !== true)
    return err({ code: "invalid-parameter", detail: "Malformed cursor" });
  return parsed.value.selection === selection ?
      ok(parsed.value)
    : err({
        code: "invalid-parameter",
        detail: "Cursor is invalid for this selection",
      });
}
