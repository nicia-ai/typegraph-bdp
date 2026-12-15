import fc from "fast-check";
import { describe, expect, it } from "vitest";

import type { BdpStore } from "../../src/store.ts";
import {
  listCap,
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

const model = tlaModel("Pagination", { MaxWrites: 12 });

// The trace writes through HTTP PUT and DELETE, continues each page at its own
// URL, and reads the change log as JSON Lines.
const storeActions = {
  enumerate: ["Enumerate"],
  revisions: ["Revisions"],
  changes: ["Changes"],
  put: ["Write"],
  delete: ["Write"],
} as const satisfies ActionsOf<
  keyof Pick<BdpStore, "enumerate" | "revisions" | "changes" | "put" | "delete">
>;

const mutations = [
  {
    name: "OrderedLog",
    before: "Append(log, Row(id, body, Len(log) + 1))",
    after: "Append(log, Row(id, body, Len(log)))",
  },
  {
    name: "CursorBinding",
    before: 'IF cap = 0 THEN ReadFault("invalid-parameter")',
    after: 'IF FALSE THEN ReadFault("invalid-parameter")',
  },
  {
    name: "CursorBinding",
    before: "cursor.selection # selection))",
    after: "FALSE))",
  },
  {
    name: "Continuation",
    before: "LET cut == IF resume THEN cursor.cut ELSE Len(log)",
    after: "LET cut == Len(log)",
  },
  {
    name: "Continuation",
    before: "chosen == IF resume THEN cursor.selection ELSE selection",
    after: "chosen == selection",
  },
  {
    name: "Continuation",
    before: "end == Min(offset + Window(stream, cap), Len(rows))",
    after: "end == Min(offset + cap, Len(rows))",
  },
  {
    name: "Continuation",
    before: "reply' = Ok(Slice(rows, offset, end), more)",
    after: "reply' = Ok(Slice(rows, offset, end), TRUE)",
  },
  {
    name: "ChangeLog",
    before: "IF limited /\\ cap = 0 THEN ReadFault",
    after: "IF FALSE THEN ReadFault",
  },
  {
    name: "ChangeLog",
    before: "LET first == Min(after, Len(log))",
    after: "LET first == 0",
  },
  {
    name: "ChangeLog",
    before: "end == IF limited THEN Min(first + cap, Len(log)) ELSE Len(log)",
    after: "end == Len(log)",
  },
] as const satisfies ReadonlyArray<Mutation>;

describeModelChecks({
  model,
  distinct: 1003,
  actionMaps: [storeActions],
  mutations,
});

const interleaved = [
  { kind: "changes", after: 0 },
  { kind: "write", id: "b", body: 1 },
  { kind: "changes", after: 0, limit: 1 },
  { kind: "changes", after: 1 },
  { kind: "enumerate", selection: "one", cap: 0 },
  { kind: "revisions", id: "a", cap: 1 },
  { kind: "write", id: "a", body: 1 },
  { kind: "enumerate", selection: "one", cap: 1 },
  { kind: "write", id: "c", body: 1 },
  { kind: "write", id: "b", body: 2 },
  { kind: "enumerate", selection: "one", cap: 1, resume: true },
  { kind: "enumerate", cap: 1, resume: true },
  { kind: "enumerate", selection: "one", cap: 1 },
  { kind: "enumerate", cap: 1, resume: true },
  { kind: "enumerate", selection: "all", cap: listCap + 1 },
  { kind: "enumerate", selection: "two", cap: 1, resume: true },
  { kind: "enumerate", selection: "all", cap: 1, resume: true },
  { kind: "revisions", id: "b", cap: 1 },
  { kind: "write", id: "b", body: 1 },
  { kind: "write", id: "b", body: 0 },
  { kind: "revisions", id: "b", cap: 1, resume: true },
  { kind: "revisions", id: "a", cap: 1, resume: true },
  { kind: "revisions", id: "b", cap: 0 },
  { kind: "revisions", id: "b", cap: 2 },
  { kind: "changes", after: 3, limit: 2 },
  { kind: "changes", after: 9 },
  { kind: "changes", after: 2, limit: 0 },
  { kind: "write", id: "a", body: 2 },
  { kind: "revisions", id: "b", cap: 2, resume: true },
  { kind: "enumerate", cap: 1, resume: true },
  { kind: "write", id: "a", body: 1 },
  { kind: "changes", after: 5 },
] as const satisfies ReadonlyArray<PageCommand>;
const writes = interleaved.filter((command) => command.kind === "write");

const cap = fc.integer({ min: 0, max: listCap + 1 });
const resume = fc.boolean();
const read: fc.Arbitrary<PageRead> = fc.oneof(
  fc
    .record({
      selection: fc.constantFrom("all", "one", "two", undefined),
      cap,
      resume,
    })
    .map(({ selection, ...page }) =>
      selection === undefined ?
        { kind: "enumerate" as const, cap: page.cap, resume: true }
      : { kind: "enumerate" as const, selection, ...page },
    ),
  fc.record({
    kind: fc.constant("revisions" as const),
    id: fc.constantFrom("a" as const, "b" as const, "c" as const),
    cap,
    resume,
  }),
  fc.record(
    {
      kind: fc.constant("changes" as const),
      after: fc.integer({ min: 0, max: 8 }),
      limit: cap,
    },
    { requiredKeys: ["kind", "after"] },
  ),
);

describe.each(storageEngines)("Pagination $name HTTP conformance", (engine) => {
  it("matches real HTTP pages across writes, selections, caps and the change log", async () => {
    const trace = await tracePages(engine, interleaved);
    expect(model.match(trace)).toEqual(conforms(trace));
  });

  it("rejects an HTTP trace that claims the change log named a cursor", async () => {
    const trace = await tracePages(engine, [{ kind: "changes", after: 0 }]);
    const continued = {
      action: "Changes",
      params: [0, false, 0],
      state: {
        reply: { code: "ok", status: 200, items: [], cursor: true },
      },
    };
    expect(model.match([...trace.slice(0, 1), continued])).toMatchObject({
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
        async (pages) => {
          const commands = pages.flatMap((reads, index) => {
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
