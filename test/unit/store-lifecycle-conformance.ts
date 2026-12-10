import fc from "fast-check";
import { describe, expect, it } from "vitest";

import type {
  StoreShell,
  StoreStorage,
} from "../../src/control-plane/store-shell.ts";
import {
  type StoreEffect,
  type StoreEvent,
  type StoreEventKind,
  type StoreState,
  transitionStore,
} from "../../src/domain/store-lifecycle.ts";
import { assertNever, requireDefined } from "../../src/result.ts";
import { propertyRuns } from "./property-budget.ts";
import {
  callActions,
  simulateStore,
  STEP_OUTCOMES,
  stepActions,
  type StepOutcome,
  STORAGE_STEPS,
  type StorageStep,
  STORE_CALLS,
  type StoreSimulation,
} from "./store-lifecycle-trace.ts";
import {
  type ActionsOf,
  conforms,
  describeModelChecks,
  type Mutation,
  tlaModel,
} from "./tla-model.ts";

const model = tlaModel("StoreLifecycle");

// The object's create, destroy, and fetch delegate one to one to the shell's
// create, destroy, and request, and its constructor to start.
const shellActions = {
  state: [],
  start: ["Activate", "ReadPresence"],
  create: ["Create", "OpenScope", "WriteRecord", "DeleteAll"],
  destroy: ["Destroy", "DeleteAll"],
  request: ["Request", "ReadRecord", "OpenScope"],
} as const satisfies ActionsOf<keyof StoreShell<never, never, never>>;
const eventActions = {
  started: ["ReadPresence"],
  create: ["Create"],
  opened: ["OpenScope", "WriteRecord"],
  "open-failed": ["ReadRecord", "OpenScope", "WriteRecord"],
  request: ["Request"],
  destroy: ["Destroy"],
} as const satisfies ActionsOf<StoreEventKind>;
const effectActions = {
  "open-stored": ["ReadRecord", "OpenScope"],
  "open-new": ["OpenScope", "WriteRecord"],
  erase: ["DeleteAll"],
  serve: ["Request", "OpenScope"],
  reply: ["Request", "Destroy", "ReadRecord", "OpenScope", "WriteRecord"],
} as const satisfies ActionsOf<StoreEffect<never>["kind"]>;
const storageActions = {
  hasRecord: ["ReadPresence"],
  readRecord: ["ReadRecord"],
  openScope: ["OpenScope"],
  writeRecord: ["WriteRecord"],
  deleteAll: ["DeleteAll"],
} as const satisfies ActionsOf<keyof StoreStorage<never, never, never>>;
const objectActions = {
  activate: ["Activate"],
  evict: ["Evict"],
} as const satisfies ActionsOf<
  keyof Pick<StoreSimulation, "activate" | "evict">
>;

// A create that answers once its open succeeds, without writing its record.
const openSkipsRecord = {
  before:
    '/\\ Await("write", "none")\n                /\\ UNCHANGED <<phase, trigger, call>>',
  after: "/\\ Opened",
} as const;
// A create that writes its record before it opens the store.
const createWritesFirst = [
  {
    before: 'call\' = "create"\n          /\\ Await("open"',
    after: 'call\' = "create"\n          /\\ Await("write"',
  },
  {
    before: "  /\\ \\/ record' = TRUE /\\ Opened",
    after:
      '  /\\ \\/ record\' = TRUE /\\ Await("open", "none") /\\ UNCHANGED <<phase, trigger, call>>',
  },
  openSkipsRecord,
] as const;
const failedCreateKeeps = {
  before:
    'Become("absent") /\\ Await("erase", "unavailable") /\\ UNCHANGED call',
  after: 'Become("absent") /\\ Finish("unavailable")',
} as const;
const destroyKeeps = {
  before:
    '     ELSE /\\ Become("absent")\n          /\\ call\' = "destroy"\n          /\\ Await("erase", "deleted")',
  after: '     ELSE /\\ Become("absent")\n          /\\ Finish("deleted")',
} as const;

const mutations = [
  {
    name: "TypeOK",
    before: 'Await("erase", "deleted")',
    after: 'Await("erase", "erased")',
  },
  {
    // A start without a record trusts that an interrupted create left nothing.
    name: "AbsentHoldsNothing",
    before:
      'ELSE Become("absent") /\\ Await("erase", "none") /\\ UNCHANGED call',
    after: 'ELSE Become("absent") /\\ Finish("none")',
  },
  { name: "AbsentHoldsNothing", ...failedCreateKeeps },
  { name: "AbsentHoldsNothing", ...destroyKeeps },
  { name: "OpenHoldsRecord", ...openSkipsRecord },
  {
    // The record is written before the open, so an eviction between a failed
    // open and its erase leaves a record of a store that never opened.
    name: "RecordOnlyOpened",
    ...requireDefined(createWritesFirst[0], "write first"),
    alongside: createWritesFirst.slice(1),
  },
  {
    // A failed store serves from its failed phase.
    name: "ServedOnlyOpen",
    before:
      '[] trigger = "request" -> Become("failed") /\\ Finish("unavailable")',
    after: '[] trigger = "request" -> Become("failed") /\\ Finish("served")',
  },
  {
    name: "FailedCreateLeavesNothing",
    ...failedCreateKeeps,
  },
  { name: "DeleteLeavesNothing", ...destroyKeeps },
  { name: "CreatedIsDurable", ...openSkipsRecord },
  {
    // A stored record that cannot open is reset instead of kept.
    name: "RecordKept",
    before:
      '[] trigger = "request" -> Become("failed") /\\ Finish("unavailable")',
    after:
      '[] trigger = "request" ->\n         Become("absent") /\\ Await("erase", "unavailable") /\\ UNCHANGED call',
  },
] as const satisfies ReadonlyArray<Mutation>;

function expectConforms(sim: StoreSimulation): void {
  const trace = sim.trace();
  expect(model.match(trace)).toEqual(conforms(trace));
}

// Ends every paused storage call with `outcome` until the call is answered.
async function settle(
  sim: StoreSimulation,
  outcome: StepOutcome = "ok",
): Promise<void> {
  for (let turn = 0; sim.view().awaiting !== undefined; turn++) {
    expect(turn, "The store call did not settle").toBeLessThan(10);
    await sim.step(outcome);
  }
}

async function openStore(): Promise<StoreSimulation> {
  const sim = simulateStore();
  await sim.activate();
  await settle(sim);
  await sim.call("create");
  await settle(sim);
  expect(sim.view()).toMatchObject({ phase: "open", tables: true });
  return sim;
}

// Between calls an absent store holds nothing and an open one holds its
// record. A failed one may hold nothing only after its presence read failed.
function expectSettledStorage(sim: StoreSimulation): void {
  const { phase, awaiting, record, tables } = sim.view();
  expect(awaiting).toBeUndefined();
  const holds = { record: record !== undefined, tables };
  if (phase === "absent")
    expect(holds).toEqual({ record: false, tables: false });
  if (phase === "open") expect(holds).toEqual({ record: true, tables: true });
}

// Brings a store's object to await `step`.
async function reach(step: StorageStep): Promise<StoreSimulation> {
  switch (step) {
    case "presence": {
      const sim = await openStore();
      await sim.evict();
      await sim.activate();
      return sim;
    }
    case "read": {
      const sim = await openStore();
      await sim.evict();
      await sim.activate();
      await sim.step("ok");
      return sim;
    }
    case "open": {
      const sim = simulateStore();
      await sim.activate();
      await settle(sim);
      await sim.call("create");
      return sim;
    }
    case "write": {
      const sim = await reach("open");
      await sim.step("ok");
      return sim;
    }
    case "erase": {
      const sim = await openStore();
      await sim.call("destroy");
      return sim;
    }
    default:
      return assertNever(step);
  }
}

describeModelChecks({
  model,
  distinct: 45,
  actionMaps: [
    shellActions,
    eventActions,
    effectActions,
    storageActions,
    objectActions,
    callActions,
    stepActions,
  ],
  mutations,
});

// One state of each phase, an opening one for each trigger, and every event.
const storeStates: ReadonlyArray<StoreState<string>> = [
  { phase: "starting" },
  { phase: "absent" },
  { phase: "opening", trigger: "start" },
  { phase: "opening", trigger: "create" },
  { phase: "opening", trigger: "request" },
  { phase: "open", handle: "h" },
  { phase: "failed" },
];
const storeEvents: ReadonlyArray<StoreEvent<string>> = [
  { kind: "started", record: "stored" },
  { kind: "started", record: "none" },
  { kind: "create" },
  { kind: "opened", handle: "h" },
  { kind: "open-failed" },
  { kind: "request" },
  { kind: "destroy" },
];
// The spec's `down` is an evicted object, which the shell models and the
// transition never sees.
const evicted = '"down"';
const unquote = (value: string): string => value.slice(1, -1);

describe("StoreLifecycle phase graph", () => {
  it("changes phase exactly as the transition does, through an action its event maps to", () => {
    const spec = new Map(
      model
        .project("phase")
        .edges.filter(({ from, to }) => from !== evicted && to !== evicted)
        .map(({ from, to, actions }) => [
          `${unquote(from)} -> ${unquote(to)}`,
          actions,
        ]),
    );
    const code = new Set<string>();
    for (const state of storeStates) {
      for (const event of storeEvents) {
        const step = transitionStore(state, event);
        if (!step.ok || step.value.next.phase === state.phase) continue;
        const edge = `${state.phase} -> ${step.value.next.phase}`;
        code.add(edge);
        const mapped = new Set<string>(eventActions[event.kind]);
        expect(
          (spec.get(edge) ?? []).filter((action) => mapped.has(action)),
          `${edge} on ${event.kind} is taken by none of ${[...mapped].join(", ")}`,
        ).not.toEqual([]);
      }
    }
    expect([...code].toSorted()).toEqual([...spec.keys()].toSorted());
  });
});

describe("StoreLifecycle trace conformance", () => {
  it("creates, serves, restarts, deletes, and answers a deleted store as missing", async () => {
    const sim = await openStore();
    await sim.call("request");
    await sim.evict();
    await sim.activate();
    await settle(sim);
    expect(sim.view().phase).toBe("open");
    await sim.call("request");
    await sim.call("destroy");
    await settle(sim);
    expect(sim.view()).toMatchObject({
      phase: "absent",
      record: undefined,
      tables: false,
    });
    await sim.call("request");
    await sim.call("destroy");
    expect(sim.trace().map(({ action }) => action)).toEqual([
      undefined,
      "Activate",
      "ReadPresence",
      "DeleteAll",
      "Create",
      "OpenScope",
      "WriteRecord",
      "Request",
      "Evict",
      "Activate",
      "ReadPresence",
      "ReadRecord",
      "OpenScope",
      "Request",
      "Destroy",
      "DeleteAll",
      "Request",
      "Destroy",
    ]);
    expectConforms(sim);
  });

  it("fails a stored record's open, answers 503 while it fails, recovers on a request, and deletes it", async () => {
    const sim = await openStore();
    await sim.evict();
    await sim.activate();
    await sim.step("ok");
    await sim.step("fault");
    expect(sim.view()).toMatchObject({ phase: "failed", awaiting: undefined });
    await sim.call("request");
    await sim.step("ok");
    await sim.step("partial");
    expect(sim.view()).toMatchObject({ phase: "failed", faults: 2 });
    expect(sim.view().record).toBeDefined();
    await sim.call("request");
    await settle(sim);
    expect(sim.view().phase).toBe("open");
    await sim.evict();
    await sim.activate();
    await sim.step("ok");
    await sim.step("fault");
    await sim.call("destroy");
    await settle(sim);
    expectSettledStorage(sim);
    expectConforms(sim);
  });

  it.each(
    STEP_OUTCOMES.filter((outcome) => outcome !== "ok").flatMap((outcome) =>
      (["open", "write"] as const).map((step) => ({ step, outcome })),
    ),
  )(
    "leaves nothing after a create whose $step ends with $outcome",
    async ({ step, outcome }) => {
      const sim = await reach(step);
      await sim.step(outcome);
      await settle(sim);
      expect(sim.view()).toMatchObject({
        phase: "absent",
        record: undefined,
        tables: false,
      });
      expectConforms(sim);
    },
  );

  it("treats an unreadable presence as a record, so opening it decides", async () => {
    const empty = simulateStore();
    await empty.activate();
    await empty.step("fault");
    expect(empty.view()).toMatchObject({ phase: "opening", awaiting: "read" });
    await empty.step("ok");
    // A never-created store answers 503 until the object starts again, and
    // declines a create for a retry: the trace observes its "unavailable".
    expect(empty.view()).toMatchObject({ phase: "failed", faults: 2 });
    await empty.call("create");
    expect(empty.view()).toMatchObject({ phase: "failed", tables: false });
    await empty.evict();
    await empty.activate();
    await settle(empty);
    expect(empty.view().phase).toBe("absent");
    expectConforms(empty);

    const stored = await reach("presence");
    await stored.step("fault");
    await settle(stored);
    expect(stored.view()).toMatchObject({ phase: "open", faults: 1 });
    expectConforms(stored);
  });

  it.each(STORAGE_STEPS)(
    "recovers when the object is evicted while it awaits %s",
    async (step) => {
      const sim = await reach(step);
      expect(sim.view().awaiting).toBe(step);
      const before = sim.view();
      await sim.evict();
      await sim.activate();
      await settle(sim);
      expectSettledStorage(sim);
      // An interrupted create or destroy leaves the store as it was before
      // the call: a create's tables without a record are erased on start.
      expect(sim.view().phase).toBe(
        step === "open" || step === "write" ? "absent" : "open",
      );
      expect(before.record === undefined).toBe(sim.view().phase === "absent");
      expectConforms(sim);
    },
  );

  it("matches random calls, storage outcomes, and evictions", async () => {
    const command = fc.record({
      pick: fc.nat({ max: 11 }),
      outcome: fc.constantFrom<StepOutcome>("ok", "ok", "fault", "partial"),
    });
    await fc.assert(
      fc.asyncProperty(
        fc.array(command, { minLength: 1, maxLength: 40 }),
        async (commands) => {
          const sim = simulateStore();
          for (const { pick, outcome } of commands) {
            const { phase, awaiting } = sim.view();
            const moves: ReadonlyArray<() => Promise<void>> =
              phase === "down" ? [sim.activate]
              : awaiting !== undefined ?
                [() => sim.step(outcome), () => sim.step(outcome), sim.evict]
              : [
                  ...STORE_CALLS.filter(
                    (kind) => kind !== "create" || phase !== "open",
                  ).map((kind) => () => sim.call(kind)),
                  sim.evict,
                ];
            await requireDefined(moves[pick % moves.length], "No move")();
            if (
              sim.view().awaiting === undefined &&
              sim.view().phase !== "down"
            )
              expectSettledStorage(sim);
          }
          const trace = sim.trace();
          expect(model.match(trace)).toEqual(conforms(trace));
        },
      ),
      { numRuns: propertyRuns({ ci: 100, local: 200 }) },
    );
  });

  it("rejects a trace in which a failed create keeps the tables it wrote", async () => {
    const sim = await reach("open");
    await sim.step("partial");
    await settle(sim);
    expectConforms(sim);
    const trace = sim.trace();
    const last = trace.length - 1;
    expect(trace[last]).toMatchObject({
      action: "DeleteAll",
      state: { answer: "unavailable", tables: false },
    });
    const forged = trace.map((entry, index) =>
      index === last ?
        { ...entry, state: { ...entry.state, tables: true } }
      : entry,
    );
    expect(model.match(forged)).toMatchObject({
      status: "mismatch",
      matched: last,
    });
  });
});
