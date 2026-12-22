import fc from "fast-check";
import { describe, expect, it } from "vitest";

import type { BdpStore } from "../../src/store.ts";
import {
  type PageCommand,
  type PageRead,
  tracePages,
} from "./pagination-trace.ts";
import { scaledRuns } from "./property-budget.ts";
import { storageEngines } from "./storage-engines.ts";
import {
  type ActionsOf,
  conforms,
  describeModelChecks,
  type Mutation,
  tlaModel,
} from "./tla-model.ts";

const model = tlaModel("Pagination", { MaxWrites: 14, MaxLimit: 9 });

// The trace calls update and delete over HTTP, and continues each window at the
// cursor in its `next` link.
const storeActions = {
  list: ["List"],
  revisions: ["Revisions"],
  export: ["Export"],
  changes: ["Changes"],
  call: ["Write"],
} as const satisfies ActionsOf<
  keyof Pick<BdpStore, "list" | "revisions" | "export" | "changes" | "call">
>;

const mutations = [
  {
    name: "OrderedLog",
    before: 'Row("revision", id, body, at + 2)',
    after: 'Row("revision", id, body, at + 1)',
  },
  {
    name: "CursorBinding",
    before: "IF limit = 0 \\/ (resume",
    after: "IF (resume",
  },
  {
    name: "CursorBinding",
    before: "cursor.read = read /\\ cursor.of = of",
    after: "cursor.read = read",
  },
  {
    name: "CursorBinding",
    before: 'read = "export" => cursor.limit = limit',
    after: "TRUE",
  },
  {
    name: "Continuation",
    before: "LET cut == IF resume THEN cursor.cut ELSE Len(log)",
    after: "LET cut == Len(log)",
  },
  {
    name: "Continuation",
    before: "offset == IF resume THEN cursor.offset ELSE 0\n           rows",
    after: "offset == 0\n           rows",
  },
  {
    name: "Continuation",
    before: "more == end < Len(rows)",
    after: "more == end <= Len(rows)",
  },
  {
    name: "Framing",
    before: 'IF read = "export" /\\ ~more THEN end ELSE 0',
    after: 'IF read = "export" /\\ ~more THEN end - offset ELSE 0',
  },
  {
    name: "Framing",
    before: 'IF read = "export" /\\ ~resume THEN cut ELSE 0',
    after: 'IF read = "export" THEN cut ELSE 0',
  },
  {
    name: "CreationOrder",
    before: "row.at = ForId(row.id, cut)[1].at",
    after: "IsHead(row, cut)",
  },
  {
    name: "LiveWalk",
    before: "SubSeq(Ids, place + 1, Len(Ids))",
    after: "SubSeq(Ids, 1, Len(Ids))",
  },
  {
    name: "LiveWalk",
    before: "SubSeq(log, first + 1, Min(first + limit, Len(log)))",
    after: "SubSeq(log, first + 1, Len(log))",
  },
] as const satisfies ReadonlyArray<Mutation>;

describeModelChecks({
  model,
  distinct: 1843,
  actionMaps: [storeActions],
  mutations,
});

const interleaved = [
  { kind: "changes", after: 0, limit: 5 },
  { kind: "export", file: "history", limit: 1 },
  { kind: "write", id: "b", body: 1 },
  { kind: "changes", after: 0, limit: 2 },
  { kind: "changes", after: 1, limit: 9 },
  { kind: "revisions", id: "a", limit: 1 },
  { kind: "revisions", id: "b", limit: 0 },
  { kind: "revisions", id: "b", limit: 1, resume: true },
  { kind: "write", id: "a", body: 1 },
  { kind: "write", id: "b", body: 2 },
  { kind: "export", file: "current", limit: 1 },
  { kind: "write", id: "c", body: 1 },
  { kind: "write", id: "a", body: 2 },
  { kind: "export", file: "current", limit: 2, resume: true },
  { kind: "export", file: "history", limit: 1, resume: true },
  { kind: "revisions", id: "a", limit: 1, resume: true },
  { kind: "export", file: "current", limit: 1, resume: true },
  { kind: "export", file: "history", limit: 2 },
  { kind: "write", id: "b", body: 0 },
  { kind: "export", file: "history", limit: 2, resume: true },
  { kind: "export", file: "history", limit: 2, resume: true },
  { kind: "revisions", id: "b", limit: 1 },
  { kind: "write", id: "b", body: 1 },
  { kind: "revisions", id: "b", limit: 1, resume: true },
  { kind: "revisions", id: "a", limit: 1, resume: true },
  { kind: "revisions", id: "b", limit: 2, resume: true },
  { kind: "list", limit: 1 },
  { kind: "list", after: "a", limit: 5 },
  { kind: "write", id: "c", body: 0 },
  { kind: "list", after: "b", limit: 5 },
  { kind: "list", after: "c", limit: 0 },
  { kind: "changes", after: 20, limit: 5 },
  { kind: "changes", after: 40, limit: 5 },
  { kind: "changes", after: 2, limit: 0 },
  { kind: "export", file: "current", limit: 5 },
] as const satisfies ReadonlyArray<PageCommand>;
const writes = interleaved.filter((command) => command.kind === "write");

const id = fc.constantFrom("a" as const, "b" as const, "c" as const);
const limit = fc.integer({ min: 0, max: 3 });
const resume = fc.boolean();
const read: fc.Arbitrary<PageRead> = fc.oneof(
  fc.record({
    kind: fc.constant("export" as const),
    file: fc.constantFrom("current" as const, "history" as const),
    limit,
    resume,
  }),
  fc.record({
    kind: fc.constant("revisions" as const),
    id,
    limit,
    resume,
  }),
  fc.record(
    { kind: fc.constant("list" as const), after: id, limit },
    { requiredKeys: ["kind", "limit"] },
  ),
  fc.record({
    kind: fc.constant("changes" as const),
    after: fc.integer({ min: 0, max: 30 }),
    limit,
  }),
);

describe.each(storageEngines)("Pagination $name HTTP conformance", (engine) => {
  it("matches real HTTP windows across writes, cursors and limits", async () => {
    const trace = await tracePages(engine, interleaved);
    expect(model.match(trace)).toEqual(conforms(trace));
  });

  it("rejects a trace whose closing segment miscounts the file", async () => {
    const trace = await tracePages(engine, [
      { kind: "export", file: "current", limit: 1 },
    ]);
    const miscounted = {
      action: "Export",
      params: ["current", 1, false],
      state: {
        reply: { code: "ok", items: [], next: false, cut: 0, count: 1 },
      },
    };
    expect(model.match([...trace.slice(0, 1), miscounted])).toMatchObject({
      status: "mismatch",
      matched: 1,
    });
  });

  it("matches generated reads interleaved across the same commits", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.array(read, { maxLength: 3 }), {
          minLength: writes.length + 1,
          maxLength: writes.length + 1,
        }),
        async (windows) => {
          const commands = windows.flatMap((reads, index) => {
            const write = writes[index];
            return write === undefined ? reads : [...reads, write];
          });
          const trace = await tracePages(engine, commands);
          expect(model.match(trace)).toEqual(conforms(trace));
        },
      ),
      { numRuns: scaledRuns({ ci: 8, local: 16 }, engine.traceRunScale) },
    );
  });
});
