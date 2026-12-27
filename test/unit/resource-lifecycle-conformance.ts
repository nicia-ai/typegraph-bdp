import fc from "fast-check";
import { describe, expect, it } from "vitest";

import type { TypeGraphStore } from "../../src/adapters/typegraph.ts";
import { requireDefined } from "../../src/result.ts";
import type { CallEngine, ChangeLog } from "../../src/store.ts";
import { scaledRuns } from "./property-budget.ts";
import {
  absences,
  type TraceCommand,
  traceStore,
} from "./resource-lifecycle-trace.ts";
import { storageEngines, withScratchLocation } from "./storage-engines.ts";
import {
  type ActionsOf,
  conforms,
  describeModelChecks,
  type Mutation,
  tlaModel,
} from "./tla-model.ts";

const model = tlaModel("ResourceLifecycle", { MaxRev: 25 });

const storeActions = {
  // Fixed when the store opens.
  catalog: [],
  capabilities: [],
  descriptors: [],
  scope: [],
  get: ["Get"],
  list: ["Observe"],
  revisions: ["Observe"],
  changes: ["Observe"],
  call: ["Create", "Update", "Delete"],
  export: ["Observe"],
  import: ["Import"],
  // The transfer itself is modeled in ImportTransfer.
  importSegment: ["Import"],
  close: ["Restart"],
} as const satisfies ActionsOf<keyof TypeGraphStore>;
const callActions = {
  contract: ["Observe"],
  saved: ["Observe"],
  call: ["Create", "Update", "Delete"],
} as const satisfies ActionsOf<keyof CallEngine>;
const changeLogActions = {
  read: ["Observe"],
  next: ["Observe"],
} as const satisfies ActionsOf<keyof ChangeLog>;

const mutations = [
  { name: "TypeOK", before: "Append(@, value)", after: "Append(@, 3)" },
  {
    name: "OneEventPerRevision",
    before: 'Row(Change(id, value), id, Head(id) + 1, ""), Leave',
    after: 'Row("updated", id, Head(id) + 1, ""), Leave',
  },
  {
    name: "RevisionsChangeState",
    before: "IF ~Live(id) THEN Settle(Absent(id), FALSE, fail)",
    after: "IF Head(id) = 0 THEN Settle(Absent(id), FALSE, fail)",
  },
  {
    name: "SavedReplyIsReal",
    before: "value |-> request'.value, reply |-> answer]",
    after: "value |-> 3 - request'.value, reply |-> answer]",
  },
  {
    name: "AppendOnly",
    before: "![id] = Append(@, value)]\n       /\\ log'",
    after: "![id] = <<value>>]\n       /\\ log'",
  },
  {
    name: "AppendOnly",
    before: "IF keyed /\\ saved # NoCall",
    after: 'IF keyed /\\ saved # NoCall /\\ saved.reply.code = "ok"',
  },
  {
    name: "CallsSettleOnce",
    before: "log' = log \\o <<Enter, Leave(answer.code)>>",
    after: "log' = log",
  },
  {
    name: "CallsSettleOnce",
    before: 'Leave("ok")>>',
    after: 'Leave("lost")>>',
  },
  {
    name: "RollbackIsSilent",
    before: 'Rollback == Refuse(Fault("rollback"))',
    after:
      "Rollback == /\\ UNCHANGED <<history, saved>> /\\ log' = Append(log, Enter) /\\ reply' = Fault(\"rollback\")",
  },
  {
    name: "ReplayReturnsOriginal",
    before: "THEN Refuse(saved.reply)",
    after: 'THEN Refuse(Fault("identity-taken"))',
  },
  {
    name: "ReplayReturnsOriginal",
    before: "IF saved.id = id /\\ saved.value = value THEN",
    after: "IF saved.id = id THEN",
  },
  {
    name: "KeyBindsReply",
    before: "saved' = IF keyed THEN",
    after: 'saved\' = IF keyed /\\ answer.code = "ok" THEN',
  },
  {
    name: "CreateNeverReuses",
    before: 'IF Head(id) > 0 THEN Settle(Fault("identity-taken")',
    after: 'IF Live(id) THEN Settle(Fault("identity-taken")',
  },
  {
    name: "AbsenceIsExplicit",
    before: 'IF absent = "refuse" \\/ condition # 0',
    after: "IF condition # 0",
  },
  {
    name: "AbsenceIsExplicit",
    before: 'IF absent = "require" THEN Settle',
    after: "IF FALSE THEN Settle",
  },
  {
    name: "GuardsHold",
    before: "ELSE IF expected # 0 /\\ expected # Head(id) THEN",
    after: "ELSE IF expected > Head(id) THEN",
  },
  {
    name: "GuardsHold",
    before: "expected # Head(id)\n          THEN",
    after: "expected > Head(id)\n          THEN",
  },
  {
    name: "GuardsHold",
    before: "condition # Body(id) THEN",
    after: "FALSE THEN",
  },
  {
    name: "UnchangedIsSilent",
    before: "IF value = Body(id) THEN Settle",
    after: "IF FALSE THEN Settle",
  },
  {
    name: "UnchangedIsSilent",
    before: "IF dryRun THEN Settle",
    after: "IF FALSE THEN Settle",
  },
  {
    name: "ImportNeverOverwrites",
    before: "Head(id) > 0 /\\ ~replace",
    after: "Live(id) /\\ ~replace",
  },
  {
    name: "Read",
    before: 'Reply("ok", id, rev, 0, history[id][rev])',
    after: 'Reply("ok", id, Head(id), 0, Body(id))',
  },
  {
    name: "Read",
    before: "owner # id \\/ rev > Head(id)",
    after: "rev > Head(id)",
  },
] as const satisfies ReadonlyArray<Mutation>;

describeModelChecks({
  model,
  distinct: 1485,
  actionMaps: [storeActions, callActions, changeLogActions],
  mutations,
  boundedMutations: [
    {
      title: "finds a revival logged as an update only with a third revision",
      mutation: {
        name: "OneEventPerRevision",
        before: 'IF Live(id) THEN "updated" ELSE "created"',
        after: 'IF Head(id) > 0 THEN "updated" ELSE "created"',
      },
      passes: { MaxRev: 2 },
      fails: {},
    },
  ],
});

// Every disposition of every command, with a fault injected before the commit
// of each kind and a durable reopen after it.
const scripted: ReadonlyArray<TraceCommand> = [
  { kind: "delete", id: "a" },
  { kind: "get", id: "a" },
  { kind: "update", id: "a", value: 1 },
  { kind: "create", id: "a", value: 1, keyed: true, fail: true },
  { kind: "restart" },
  { kind: "create", id: "b", value: 2, keyed: true },
  { kind: "create", id: "b", value: 2, keyed: true },
  { kind: "create", id: "a", value: 1, keyed: true },
  { kind: "update", id: "a", value: 1, absent: "upsert", expected: 1 },
  { kind: "update", id: "a", value: 1, absent: "upsert", fail: true },
  { kind: "update", id: "a", value: 1, absent: "require" },
  { kind: "update", id: "a", value: 2, absent: "require" },
  { kind: "update", id: "a", value: 2, expected: 2 },
  { kind: "update", id: "a", value: 2, expected: 1, condition: 2 },
  { kind: "update", id: "a", value: 2, condition: 1, fail: true },
  { kind: "restart" },
  { kind: "update", id: "a", value: 2, expected: 1, condition: 1 },
  { kind: "update", id: "a", value: 2, expected: 2 },
  { kind: "update", id: "a", value: 2, fail: true },
  { kind: "create", id: "a", value: 2 },
  { kind: "delete", id: "a", expected: 1 },
  { kind: "delete", id: "a", condition: 1 },
  { kind: "delete", id: "a", expected: 2, dryRun: true },
  { kind: "delete", id: "a", fail: true },
  { kind: "restart" },
  { kind: "delete", id: "a", expected: 2, condition: 2 },
  { kind: "delete", id: "a" },
  { kind: "create", id: "a", value: 2 },
  { kind: "update", id: "a", value: 2 },
  { kind: "update", id: "a", value: 2, absent: "upsert", condition: 2 },
  { kind: "update", id: "a", value: 2, absent: "upsert", expected: 2 },
  { kind: "import", id: "a", value: 2 },
  { kind: "import", id: "a", value: 2, replace: true, fail: true },
  { kind: "get", id: "a" },
  { kind: "get", id: "a", expected: 1 },
  { kind: "get", id: "a", expected: 3 },
  { kind: "get", id: "a", expected: 4 },
  { kind: "get", id: "a", expected: 1, owner: "b" },
  { kind: "update", id: "a", value: 2, absent: "upsert", expected: 3 },
  { kind: "import", id: "a", value: 2 },
  { kind: "import", id: "a", value: 1 },
  { kind: "import", id: "a", value: 1, replace: true, fail: true },
  { kind: "restart" },
  { kind: "import", id: "a", value: 1, replace: true },
  { kind: "delete", id: "a" },
  { kind: "import", id: "a", value: 2, replace: true },
  { kind: "delete", id: "b" },
  { kind: "restart" },
  { kind: "create", id: "b", value: 2, keyed: true },
];

const id = fc.constantFrom("a" as const, "b" as const);
const value = fc.constantFrom(1 as const, 2 as const);
const fail = fc.boolean();
const guards = {
  expected: fc.integer({ min: 0, max: 4 }),
  condition: value,
};
const command: fc.Arbitrary<TraceCommand> = fc.oneof(
  fc.record({
    kind: fc.constant("create" as const),
    id,
    value,
    fail,
    keyed: fc.boolean(),
  }),
  fc.record(
    {
      kind: fc.constant("update" as const),
      id,
      value,
      fail,
      absent: fc.constantFrom("refuse" as const, "upsert" as const),
      ...guards,
    },
    { requiredKeys: ["kind", "id", "value", "fail", "absent"] },
  ),
  fc.record({
    kind: fc.constant("update" as const),
    id,
    value,
    fail,
    absent: fc.constantFrom(...absences),
  }),
  fc.record(
    {
      kind: fc.constant("delete" as const),
      id,
      fail,
      dryRun: fc.boolean(),
      ...guards,
    },
    { requiredKeys: ["kind", "id", "fail"] },
  ),
  fc.record({
    kind: fc.constant("import" as const),
    id,
    value,
    fail,
    replace: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant("get" as const),
    id,
    expected: guards.expected,
    owner: id,
  }),
);

describe.each(storageEngines)(
  "ResourceLifecycle $name trace conformance",
  (engine) => {
    it("matches every outcome of a scripted history, its staged rollbacks and its durable reopens", async () => {
      const trace = await withScratchLocation((location) =>
        traceStore({ engine, location, commands: scripted }),
      );
      expect(model.match(trace)).toEqual(conforms(trace));
    });

    it("matches random successful, refused and failed commands in their recorded order", async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.array(command, { minLength: 1, maxLength: 25 }),
          async (commands) => {
            const trace = await traceStore({ engine, commands });
            expect(model.match(trace)).toEqual(conforms(trace));
          },
        ),
        { numRuns: scaledRuns({ ci: 30, local: 50 }, engine.traceRunScale) },
      );
    });

    it("rejects a trace whose commit left no event in the log", async () => {
      const trace = await traceStore({
        engine,
        commands: [{ kind: "create", id: "a", value: 1 }],
      });
      expect(model.match(trace)).toEqual(conforms(trace));
      const [initial, committed] = trace;
      const { params: _params, ...claimed } = requireDefined(
        committed,
        "The create was not observed",
      );
      // The request state already pins the inputs. Omitting the redundant argument list keeps
      // everystate's mismatch diagnostics on the bounded action search.
      const forged = [
        requireDefined(initial, "The initial state was not observed"),
        { ...claimed, state: { ...claimed.state, log: [] } },
      ];
      expect(model.match(forged, {})).toMatchObject({
        status: "mismatch",
        matched: 1,
      });
    });
  },
);
