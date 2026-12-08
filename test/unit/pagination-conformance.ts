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

// The trace writes through HTTP PUT and DELETE.
const storeActions = {
  list: ["List"],
  revisions: ["Revisions"],
  pull: ["Pull"],
  put: ["Write"],
  delete: ["Write"],
} as const satisfies ActionsOf<
  keyof Pick<BdpStore, "list" | "revisions" | "pull" | "put" | "delete">
>;

const mutations = [
  {
    name: "OrderedLog",
    before: "Append(log, Row(id, body, Len(log) + 1))",
    after: "Append(log, Row(id, body, Len(log)))",
  },
  {
    name: "CursorBinding",
    before: "cursor.stream # stream \\/ cursor.selection # selection",
    after: "cursor.stream # stream",
  },
  {
    name: "SnapshotWindow",
    before: 'IF stream = "list" /\\ cap > ListCap THEN ListCap ELSE cap',
    after: "cap",
  },
  {
    name: "SnapshotWindow",
    before: 'IF resume /\\ stream # "changes" THEN cursor.cut ELSE Len(log)',
    after: "Len(log)",
  },
  {
    name: "SnapshotWindow",
    before: 'stream = "list" -> ListAt(selection, cut)',
    after: 'stream = "list" -> ListAt("all", cut)',
  },
  {
    name: "LiveFeed",
    before: 'stream = "changes" \\/ ~head',
    after: "~head",
  },
  {
    name: "LiveFeed",
    before:
      "IF resume THEN cursor.offset ELSE IF from > 0 THEN from - 1 ELSE 0",
    after: "IF resume THEN cursor.offset ELSE from",
  },
] as const satisfies ReadonlyArray<Mutation>;

describeModelChecks({
  model,
  distinct: 6146,
  actionMaps: [storeActions],
  mutations,
});

const interleaved = [
  { kind: "changes", cap: 1 },
  { kind: "write", id: "b", body: 1 },
  { kind: "changes", cap: 1, resume: true },
  { kind: "changes", cap: 1, resume: true },
  { kind: "write", id: "a", body: 1 },
  { kind: "changes", cap: 1, resume: true },
  { kind: "list", selection: "one", cap: 1 },
  { kind: "write", id: "b", body: 2 },
  { kind: "list", selection: "one", cap: 1, resume: true },
  { kind: "list", selection: "two", cap: 1, resume: true },
  { kind: "revisions", id: "b", cap: 1, resume: true },
  { kind: "list", selection: "two", cap: listCap + 1 },
  { kind: "list", selection: "two", cap: listCap },
  { kind: "write", id: "b", body: 1 },
  { kind: "revisions", id: "b", cap: 1 },
  { kind: "write", id: "b", body: 2 },
  { kind: "write", id: "b", body: 0 },
  { kind: "revisions", id: "a", cap: 2, resume: true },
  { kind: "revisions", id: "b", cap: 2, resume: true },
  { kind: "revisions", id: "b", cap: 3 },
  { kind: "revisions", id: "b", cap: 3, resume: true },
  { kind: "list", selection: "all", cap: 2 },
  { kind: "changes", cap: 2, from: 3 },
  { kind: "changes", cap: 2, resume: true, from: 1 },
  { kind: "changes", cap: 2, resume: true },
  { kind: "changes", cap: 1, from: 8 },
  { kind: "write", id: "a", body: 2 },
  { kind: "changes", cap: 1, resume: true },
  { kind: "write", id: "a", body: 1 },
  { kind: "changes", cap: 1, resume: true },
] as const satisfies ReadonlyArray<PageCommand>;
const writes = interleaved.filter((command) => command.kind === "write");

const cap = fc.integer({ min: 1, max: listCap + 2 });
const resume = fc.boolean();
const read: fc.Arbitrary<PageRead> = fc.oneof(
  fc.record({
    kind: fc.constant("list" as const),
    selection: fc.constantFrom("all" as const, "one" as const, "two" as const),
    cap,
    resume,
  }),
  fc.record({
    kind: fc.constant("revisions" as const),
    id: fc.constantFrom("a" as const, "b" as const),
    cap,
    resume,
  }),
  fc.record(
    {
      kind: fc.constant("changes" as const),
      cap,
      resume,
      from: fc.integer({ min: 1, max: 8 }),
    },
    { requiredKeys: ["kind", "cap", "resume"] },
  ),
);

describe.each(storageEngines)("Pagination $name HTTP conformance", (engine) => {
  it("matches real HTTP cursors across writes, filter changes, caps, and feed edges", async () => {
    const trace = await tracePages(engine, interleaved);
    expect(model.match(trace)).toEqual(conforms(trace));
  });

  it("rejects an HTTP trace that claims an empty head cursor vanished", async () => {
    const trace = await tracePages(engine, [{ kind: "changes", cap: 1 }]);
    const vanished = {
      action: "Pull",
      params: [1, false, 0],
      state: {
        reply: {
          code: "ok",
          status: 200,
          items: [],
          head: true,
          cursor: false,
        },
      },
    };
    expect(model.match([...trace.slice(0, 1), vanished])).toMatchObject({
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
