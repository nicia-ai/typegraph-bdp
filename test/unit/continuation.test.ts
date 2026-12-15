import { describe, expect, it } from "vitest";

import {
  filterSchema,
  pageCursorSchema,
  resourceIdSchema,
} from "../../src/contracts.ts";
import {
  type Continuation,
  continuationCursor,
  type ReadTarget,
  resumeRead,
} from "../../src/http/continuation.ts";

// The HTTP layer's own binding of a cursor to its read. The store binds its
// position to the filter as well, so over the wire these refusals are layered;
// here each one is checked alone.
const position = pageCursorSchema.parse("signed-store-position");
const ready = filterSchema.parse([
  { kind: "compare", field: ["body", "status"], op: "eq", value: "ready" },
]);
const respelled = filterSchema.parse([
  { kind: "compare", field: ["body", "status"], op: "eq", value: "ready" },
]);
const done = filterSchema.parse([
  { kind: "compare", field: ["body", "status"], op: "eq", value: "done" },
]);
const a = resourceIdSchema.parse("a");
const b = resourceIdSchema.parse("b");

const enumeration: Continuation = {
  read: "enumerate",
  where: ready,
  projection: { include: ["/type"] },
  position,
};
const history: Continuation = { read: "revisions", id: a, position };

const resume = (
  continuation: Continuation,
  target: ReadTarget,
  projection?: Readonly<{ include?: ReadonlyArray<string> }>,
) =>
  resumeRead({
    token: continuationCursor(continuation),
    target,
    projection,
  });

describe("resuming a read from its cursor", () => {
  it("continues the read the cursor names, with or without its selection repeated", () => {
    for (const result of [
      resume(enumeration, { read: "enumerate" }),
      resume(enumeration, { read: "enumerate", where: respelled }),
      resume(enumeration, { read: "enumerate" }, { include: ["/type"] }),
      resume(history, { read: "revisions", id: a }),
    ])
      expect(result).toMatchObject({ ok: true });
  });

  it("refuses another read, another resource, a different selection and a malformed token", () => {
    expect({
      read: resume(enumeration, { read: "revisions", id: a }),
      resource: resume(history, { read: "revisions", id: b }),
      selection: resume(enumeration, { read: "enumerate", where: done }),
      projection: resume(
        enumeration,
        { read: "enumerate" },
        { include: ["/body"] },
      ),
      malformed: resumeRead({
        token: "not a token",
        target: { read: "enumerate" },
        projection: undefined,
      }),
    }).toStrictEqual({
      read: { ok: false, error: "The cursor continues a different read" },
      resource: { ok: false, error: "The cursor continues a different read" },
      selection: {
        ok: false,
        error: "The cursor continues a different selection",
      },
      projection: {
        ok: false,
        error: "The cursor continues a different projection",
      },
      malformed: { ok: false, error: "Malformed cursor" },
    });
  });
});
