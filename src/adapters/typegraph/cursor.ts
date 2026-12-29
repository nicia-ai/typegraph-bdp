import { createHmac, timingSafeEqual } from "node:crypto";

import { z } from "zod";

import {
  type Fault,
  type PageCursor,
  pageCursorSchema,
} from "../../contracts.ts";
import { parseJsonWith } from "../../parsing.ts";
import { err, ok, type Result } from "../../result.ts";

// Where a read of a fixed cut resumes. The token is signed, so only a cursor
// this scope minted continues one, and it names the read it belongs to.

const position = {
  // The log ordinal the first window was read at.
  cut: z.int().nonnegative(),
  after: z.int().nonnegative(),
};
const revisionsCursor = z
  .strictObject({ ...position, read: z.literal("revisions"), id: z.string() })
  .readonly();
const exportCursor = z
  .strictObject({
    ...position,
    read: z.literal("export"),
    mode: z.enum(["current", "history", "data-only"]),
    limit: z.int().positive(),
    count: z.int().nonnegative(),
  })
  .readonly();
// A List names the time its computed properties were read at, and the packages
// that defined them.
const listCursor = z
  .strictObject({
    read: z.literal("list"),
    cut: position.cut,
    now: z.iso.datetime(),
    catalog: z.string(),
  })
  .readonly();
const cursorSchema = z.discriminatedUnion("read", [
  listCursor,
  revisionsCursor,
  exportCursor,
]);
type Cursor = z.infer<typeof cursorSchema>;

const TOKEN = /^([\w-]+)\.([\w-]+)$/u;

const signatureOf = (payload: string, key: string): string =>
  createHmac("sha256", key).update(payload).digest("base64url");

export function encodeCursor(cursor: Cursor, key: string): PageCursor {
  const payload = Buffer.from(JSON.stringify(cursor)).toString("base64url");
  return pageCursorSchema.parse(`${payload}.${signatureOf(payload, key)}`);
}

const refuse = (detail: string): Result<never, Fault> =>
  err({ code: "invalid-parameter", detail });

export function decodeCursor<R extends Cursor["read"]>(
  input: Readonly<{ key: string; token: PageCursor; read: R }>,
): Result<Extract<Cursor, { read: R }>, Fault> {
  const { key, token, read } = input;
  const [, payload = "", signature = ""] = TOKEN.exec(token) ?? [];
  if (payload === "") return refuse("Malformed cursor");
  const expected = Buffer.from(signatureOf(payload, key));
  const actual = Buffer.from(signature);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected))
    return refuse("The cursor was not minted by this scope");
  const parsed = parseJsonWith(
    Buffer.from(payload, "base64url").toString("utf8"),
    cursorSchema,
  );
  return parsed.ok && isRead(parsed.value, read) ?
      ok(parsed.value)
    : refuse("The cursor continues a different read");
}

const isRead = <R extends Cursor["read"]>(
  cursor: Cursor,
  read: R,
): cursor is Extract<Cursor, { read: R }> => cursor.read === read;
