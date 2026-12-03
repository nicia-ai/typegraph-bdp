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
import { type Mutation, tlaModel } from "./tla-model.ts";

const model = tlaModel("Pagination");
const traceConfig = model.config.replace("MaxWrites = 4", "MaxWrites = 12");
const paginationActions = {
  list: ["List"],
  revisions: ["Revisions"],
  pull: ["Pull"],
} as const satisfies Readonly<
  Record<
    keyof Pick<BdpStore, "list" | "revisions" | "pull">,
    ReadonlyArray<string>
  >
>;

const mutations = [
  {
    name: "OrderedLog",
    status: "invariant",
    before: "Append(log, Row(id, body, Len(log) + 1))",
    after: "Append(log, Row(id, body, Len(log)))",
  },
  {
    name: "CursorBinding",
    status: "action-property",
    before: "cursor.stream # stream \\/ cursor.selection # selection",
    after: "cursor.stream # stream",
  },
  {
    name: "CursorBinding",
    status: "action-property",
    before: 'stream = "list" /\\ cap > ListCap',
    after: "FALSE",
  },
  {
    name: "SnapshotWindow",
    status: "action-property",
    before: 'IF resume /\\ stream # "changes" THEN cursor.cut ELSE Len(log)',
    after: "Len(log)",
  },
  {
    name: "SnapshotWindow",
    status: "action-property",
    before: 'stream = "list" -> ListAt(selection, cut)',
    after: 'stream = "list" -> ListAt("all", cut)',
  },
  {
    name: "LiveFeed",
    status: "action-property",
    before: 'stream = "changes" \\/ ~head',
    after: "~head",
  },
  {
    name: "LiveFeed",
    status: "action-property",
    before:
      "IF resume THEN cursor.offset ELSE IF from > 0 THEN from - 1 ELSE 0",
    after: "IF resume THEN cursor.offset ELSE from",
  },
] as const satisfies ReadonlyArray<Mutation>;

describe("Pagination model", () => {
  it("exhausts the bounded graph and maps pagination port actions", () => {
    expect(model.explore()).toMatchObject({ status: "ok", queue: 0 });
    for (const action of Object.values(paginationActions).flat()) {
      expect(model.source).toMatch(new RegExp(`^${action}\\(.*\\) ==`, "mu"));
    }
  }, 20_000);

  it.each(mutations)("rejects a mutant with $name ($after)", (mutation) => {
    expect(model.checkMutant(mutation)).toMatchObject({
      name: mutation.name,
      status: mutation.status,
    });
  });
});

describe.each(storageEngines)("Pagination $name HTTP conformance", (engine) => {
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
  it("matches real HTTP cursors across writes, filter changes, caps, and feed edges", async () => {
    const trace = await tracePages(engine, interleaved);
    const result = model.match(trace, traceConfig);
    expect(result).toMatchObject({
      status: "conforms",
      matched: trace.length,
      ignored: 0,
    });
  });

  it("rejects an HTTP trace that claims an empty head cursor vanished", async () => {
    const trace = await tracePages(engine, [{ kind: "changes", cap: 1 }]);
    const bad = [
      ...trace.slice(0, 1),
      {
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
      },
    ];
    expect(model.match(bad, traceConfig)).toMatchObject({
      status: "mismatch",
      matched: 1,
    });
  });

  it("matches generated reads interleaved across the same commits", async () => {
    const id = fc.constantFrom("a" as const, "b" as const);
    const cap = fc.integer({ min: 1, max: listCap + 1 });
    const resume = fc.boolean();
    const read: fc.Arbitrary<PageRead> = fc.oneof(
      fc.record({
        kind: fc.constant("list" as const),
        selection: fc.constantFrom(
          "all" as const,
          "one" as const,
          "two" as const,
        ),
        cap,
        resume,
      }),
      fc.record({ kind: fc.constant("revisions" as const), id, cap, resume }),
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
    const writes = interleaved.filter((command) => command.kind === "write");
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
          const result = model.match(trace, traceConfig);
          expect(result).toMatchObject({
            status: "conforms",
            matched: trace.length,
            ignored: 0,
          });
        },
      ),
      { numRuns: scaledRuns({ ci: 8, local: 16 }, engine.traceRunScale) },
    );
  }, 20_000);
});
