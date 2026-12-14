import { createHmac, timingSafeEqual } from "node:crypto";

import { z } from "zod";

import {
  type Fault,
  type PageCursor,
  pageCursorSchema,
  resourceIdSchema,
} from "../../contracts.ts";
import { parseJsonWith } from "../../parsing.ts";
import { err, ok, type Result } from "../../result.ts";

const snapshot = {
  selection: z.string(),
  snapshot: z.int().nonnegative(),
  intrinsicSnapshot: z.int().nonnegative(),
};
const enumerateCursor = z
  .strictObject({
    ...snapshot,
    stream: z.literal("enumerate"),
    // Absent at the snapshot's first row.
    afterId: resourceIdSchema.optional(),
  })
  .readonly();
const revisionsCursor = z
  .strictObject({
    ...snapshot,
    stream: z.literal("revisions"),
    // Zero at the history's first revision.
    afterOrdinal: z.int().nonnegative(),
  })
  .readonly();
const changesCursor = z
  .strictObject({
    stream: z.literal("changes"),
    selection: z.string(),
    afterOrdinal: z.int().nonnegative(),
  })
  .readonly();
const cursorSchema = z.discriminatedUnion("stream", [
  enumerateCursor,
  revisionsCursor,
  changesCursor,
]);
type Cursor = z.infer<typeof cursorSchema>;
export type CursorOf = Readonly<{
  enumerate: z.infer<typeof enumerateCursor>;
  revisions: z.infer<typeof revisionsCursor>;
  changes: z.infer<typeof changesCursor>;
}>;
export type Stream<S extends Cursor["stream"] = Cursor["stream"]> = Readonly<{
  stream: S;
  selection: string;
}>;

function isStream<S extends Cursor["stream"]>(
  cursor: Cursor,
  stream: Stream<S>,
): cursor is CursorOf[S] {
  return (
    cursor.stream === stream.stream && cursor.selection === stream.selection
  );
}

export function encodeCursor(cursor: Cursor, key: string): PageCursor {
  const payload = Buffer.from(JSON.stringify(cursor)).toString("base64url");
  return pageCursorSchema.parse(
    `${payload}.${createHmac("sha256", key).update(payload).digest("base64url")}`,
  );
}

export function decodeCursor<S extends Cursor["stream"]>(
  input: Readonly<{ key: string; token: PageCursor; stream: Stream<S> }>,
): Result<CursorOf[S], Fault> {
  const { key, token, stream } = input;
  const [payload, signature, extra] = token.split(".");
  if (
    payload === undefined ||
    signature === undefined ||
    extra !== undefined ||
    !/^[\w-]+$/u.test(payload)
  ) {
    return err({ code: "invalid-parameter", detail: "Malformed cursor" });
  }
  const expected = Buffer.from(
    createHmac("sha256", key).update(payload).digest("base64url"),
  );
  const actual = Buffer.from(signature);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    return err({
      code: "invalid-parameter",
      detail: "Cursor is invalid for this scope",
    });
  }
  const parsed = parseJsonWith(
    Buffer.from(payload, "base64url").toString("utf8"),
    cursorSchema,
  );
  if (!parsed.ok || !isStream(parsed.value, stream)) {
    return err({
      code: "invalid-parameter",
      detail: "Cursor is invalid for this stream or selection",
    });
  }
  return ok(parsed.value);
}
