import fc from "fast-check";
import { describe, expect, it } from "vitest";

import type { TypeGraphStore } from "../../src/adapters/typegraph.ts";
import { requireDefined } from "../../src/result.ts";
import { scaledRuns } from "./property-budget.ts";
import { type TraceCommand, traceStore } from "./resource-lifecycle-trace.ts";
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
  create: ["Create"],
  put: ["Put", "Claim"],
  patch: ["Patch"],
  delete: ["Delete"],
  get: ["Get"],
  enumerate: ["List"],
  revisions: ["Revisions"],
  changes: ["Pull"],
  configureIntrinsics: ["ConfigureIntrinsics"],
  close: ["Restart"],
} as const satisfies ActionsOf<keyof TypeGraphStore>;

const mutations = [
  {
    name: "TypeOK",
    before: "Append(@, value)",
    after: "Append(@, 3)",
  },
  {
    name: "ExactlyOneEvent",
    before:
      "events' = Append(events, [id |-> id, rev |-> Head(id) + 1,\n                                    kind |-> Disposition(id, value)])",
    after: "UNCHANGED events",
  },
  {
    name: "PermanentRetirement",
    before:
      'ELSE IF verb # "put" /\\ Head(id) = 0 THEN Reject("resource-not-found")',
    after:
      'ELSE IF verb = "patch" /\\ Head(id) = 0 THEN Reject("resource-not-found")',
  },
  {
    name: "ReplayPointsToCreation",
    before: "IF bind THEN id ELSE replay",
    after: "IF bind THEN CHOOSE other \\in Ids : other # id ELSE replay",
  },
  {
    name: "AppendOnly",
    before: "Append(@, value)",
    after:
      "Append(IF Head(id) = 0 THEN @ ELSE [@ EXCEPT ![1] = 2 - history[id][1] + 1], value)",
  },
  {
    name: "SilentWithoutCommit",
    before: 'Reply("ok", id, Head(id) + 1, Len(events) + 1, 0)',
    after: 'Reply("ok", id, Head(id) + 1, 0, 0)',
  },
  {
    name: "DeleteIsIdempotent",
    before: "ELSE IF preview THEN Keep(id, 0)",
    after: "ELSE IF preview THEN Keep(id, Head(id))",
  },
  {
    name: "ClaimNeverReuses",
    before: 'IF claim /\\ Head(id) > 0 THEN Reject("identity-taken")',
    after: 'IF claim /\\ Head(id) > 0 THEN Reject("resource-erased")',
  },
  {
    name: "CasRejectsStale",
    before:
      'ELSE IF expected # 0 /\\ expected # Head(id) THEN Reject("revision-mismatch")',
    after: 'ELSE IF FALSE THEN Reject("revision-mismatch")',
  },
  {
    name: "StateGuardRejects",
    before: 'THEN Reject("precondition-failed")',
    after: "THEN Keep(id, Head(id))",
  },
  {
    name: "IdenticalWriteIsSilent",
    before:
      "ELSE IF Head(id) > 0 /\\ history[id][Head(id)] = value THEN Keep(id, Head(id))",
    after:
      "ELSE IF Head(id) > 0 /\\ history[id][Head(id)] = value THEN Stage(id, value, FALSE, fail)",
  },
  {
    name: "RollbackIsSilent",
    before: 'IF fail THEN Reject("rollback")',
    after: 'IF FALSE THEN Reject("rollback")',
  },
  {
    name: "ReplayReturnsOriginal",
    before: 'IF keyed /\\ replay # "" THEN Keep(replay, 1)',
    after: 'IF keyed /\\ replay # "" THEN Keep(id, 1)',
  },
  {
    name: "PinnedRead",
    before: 'Reply("ok", id, at, 0, history[id][at])',
    after: 'Reply("ok", id, Head(id), 0, history[id][Head(id)])',
  },
  {
    name: "PinnedRead",
    before: "owner # id \\/ rev > Head(id)",
    after: "rev > Head(id)",
  },
] as const satisfies ReadonlyArray<Mutation>;

describeModelChecks({
  model,
  distinct: 2609,
  actionMaps: [storeActions],
  mutations,
  boundedMutations: [
    {
      title: "finds resurrection only once a third revision is in bounds",
      mutation: {
        name: "PermanentRetirement",
        before:
          'ELSE IF verb # "delete" /\\ Retired(id) THEN Reject("resource-erased")',
        after:
          'ELSE IF verb # "delete" /\\ Retired(id) /\\ Head(id) # 2 THEN Reject("resource-erased")',
      },
      passes: { MaxRev: 2 },
      fails: {},
    },
  ],
});

const scripted: ReadonlyArray<TraceCommand> = [
  { kind: "delete", id: "a" },
  { kind: "create", id: "a", value: 1, keyed: true, fail: true },
  { kind: "get", id: "a" },
  { kind: "restart" },
  { kind: "create", id: "b", value: 2, keyed: true },
  { kind: "create", id: "a", value: 1, keyed: true },
  { kind: "claim", id: "a", value: 1 },
  { kind: "put", id: "a", value: 1, expected: 1, fail: true },
  { kind: "put", id: "a", value: 1, expected: 2 },
  { kind: "patch", id: "a", value: 2, expected: 1, condition: 2 },
  { kind: "patch", id: "a", value: 2, expected: 1, condition: 1, fail: true },
  { kind: "restart" },
  { kind: "patch", id: "a", value: 2, expected: 1, condition: 1 },
  { kind: "patch", id: "a", value: 2, expected: 2, fail: true },
  { kind: "put", id: "a", value: 1, expected: 2, fail: true },
  { kind: "put", id: "a", value: 1, expected: 2 },
  { kind: "delete", id: "a", expected: 3, fail: true },
  { kind: "restart" },
  { kind: "delete", id: "a", expected: 3, preview: true },
  { kind: "delete", id: "a", expected: 3 },
  { kind: "claim", id: "a", value: 2 },
  { kind: "create", id: "a", value: 2 },
  { kind: "put", id: "a", value: 2 },
  { kind: "patch", id: "a", value: 2 },
  { kind: "delete", id: "a", expected: 3 },
  { kind: "delete", id: "a", expected: 4 },
  { kind: "get", id: "a" },
  { kind: "get", id: "a", expected: 1 },
  { kind: "get", id: "a", expected: 4 },
  { kind: "get", id: "a", expected: 1, revisionOwner: "b" },
  { kind: "get", id: "a", expected: 5 },
  { kind: "delete", id: "b" },
  { kind: "restart" },
  { kind: "create", id: "a", value: 1, keyed: true },
];

const id = fc.constantFrom("a" as const, "b" as const);
const value = fc.constantFrom(1 as const, 2 as const);
const expected = fc.integer({ min: 0, max: 4 });
const fail = fc.boolean();
const command: fc.Arbitrary<TraceCommand> = fc.oneof(
  fc.record({
    kind: fc.constant("create" as const),
    id,
    value,
    fail,
    keyed: fc.boolean(),
  }),
  fc.record({ kind: fc.constant("claim" as const), id, value, fail }),
  fc.record(
    {
      kind: fc.constantFrom("put" as const, "patch" as const),
      id,
      value,
      fail,
      expected,
      condition: value,
    },
    { requiredKeys: ["kind", "id", "value", "fail", "expected"] },
  ),
  fc.record({
    kind: fc.constant("delete" as const),
    id,
    fail,
    expected,
    preview: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant("get" as const),
    id,
    expected,
    revisionOwner: id,
  }),
);

describe.each(storageEngines)(
  "ResourceLifecycle $name trace conformance",
  (engine) => {
    it("matches all observed outcomes, including four staged rollbacks and durable reopen", async () => {
      const trace = await withScratchLocation((location) =>
        traceStore({ engine, location, commands: scripted }),
      );
      expect(model.match(trace)).toEqual(conforms(trace));
    });

    it("matches random successful, rejected, and failed commands in their recorded order", async () => {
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

    it("rejects a trace that claims a committed revision with no changefeed event", async () => {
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
        { ...claimed, state: { ...claimed.state, events: [] } },
      ];
      expect(model.match(forged, {})).toMatchObject({
        status: "mismatch",
        matched: 1,
      });
    });
  },
);
