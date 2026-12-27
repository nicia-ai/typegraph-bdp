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

// The trace calls update and delete over HTTP, and continues each read with
// what its last part gave it.
const storeActions = {
  list: ["List", "Follow"],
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
    before: "offset == IF resume THEN cursor.offset ELSE 0\n       IN",
    after: "offset == 0\n       IN",
  },
  {
    name: "Continuation",
    before: 'Serve(cursor.read, "", cursor.limit, cursor.cut, cursor.offset)',
    after: 'Serve(cursor.read, "", cursor.limit, Len(log), cursor.offset)',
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
    before: 'IF read = "export" /\\ ~request\'.resume THEN cut ELSE 0',
    after: 'IF read = "export" THEN cut ELSE 0',
  },
  {
    name: "CreationOrder",
    before: "row.at = ForId(row.id, cut)[1].at",
    after: "IsHead(row, cut)",
  },
  {
    name: "Walk",
    before: "ForId(id, cut) # <<>> /\\ Latest(id, cut).body # 0)",
    after: "ForId(id, cut) # <<>>)",
  },
  {
    name: "Walk",
    before: "SelectSeq(Ids, LAMBDA id",
    after: 'SelectSeq(<<"c", "a", "b">>, LAMBDA id',
  },
  {
    name: "Walk",
    before: "SubSeq(log, after + 1, Min(after + limit, Len(log)))",
    after: "SubSeq(log, 1, Min(limit, Len(log)))",
  },
  {
    name: "Walk",
    before: "IF limit = 0 \\/ after > Len(log) THEN",
    after: "IF limit = 0 THEN",
  },
] as const satisfies ReadonlyArray<Mutation>;

describeModelChecks({
  model,
  distinct: 2227,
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
  { kind: "write", id: "c", body: 0 },
  { kind: "follow" },
  { kind: "follow" },
  { kind: "list", limit: 1 },
  { kind: "revisions", id: "b", limit: 1, resume: true },
  { kind: "list", limit: 0 },
  { kind: "changes", after: 3, limit: 9 },
  { kind: "write", id: "c", body: 2 },
  { kind: "follow" },
  { kind: "changes", after: 24, limit: 5 },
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
  fc.record({ kind: fc.constant("list" as const), limit }),
  fc.record({ kind: fc.constant("follow" as const) }),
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
