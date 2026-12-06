import type { Observation } from "everystate";

import {
  createStoreShell,
  type StoreShell,
  type StoreStorage,
} from "../../src/control-plane/store-shell.ts";
import type { StoreReply } from "../../src/domain/store-lifecycle.ts";
import { AppError } from "../../src/errors.ts";
import { assertNever, requireDefined } from "../../src/result.ts";
import { handoff } from "./tla-model.ts";

// Drives the real store shell and lifecycle over an in-memory stand-in for a
// Durable Object's storage. Every storage call pauses until the run decides
// its outcome, so a run takes one specs/StoreLifecycle.tla step at a time. An
// eviction drops the object between any two steps: its paused call never
// resumes, its storage stays as it was, and the next call starts a new shell.

export const STORAGE_STEPS = [
  "presence",
  "read",
  "open",
  "write",
  "erase",
] as const;
export type StorageStep = (typeof STORAGE_STEPS)[number];

export const stepActions = {
  presence: "ReadPresence",
  read: "ReadRecord",
  open: "OpenScope",
  write: "WriteRecord",
  erase: "DeleteAll",
} as const satisfies Readonly<Record<StorageStep, string>>;

// How a paused storage call ends: it succeeds, throws, or, for an open,
// writes the store's tables and then throws.
export const STEP_OUTCOMES = ["ok", "fault", "partial"] as const;
export type StepOutcome = (typeof STEP_OUTCOMES)[number];

export const STORE_CALLS = ["create", "request", "destroy"] as const;
export type StoreCallKind = (typeof STORE_CALLS)[number];

export const callActions = {
  create: "Create",
  request: "Request",
  destroy: "Destroy",
} as const satisfies Readonly<Record<StoreCallKind, string>>;
type InFlight = StoreCallKind | "start" | "none";
type Answer = StoreReply | "served" | "none";
type Phase = ReturnType<TestShell["state"]>["phase"] | "down";

type TestShell = StoreShell<string, string, string>;
type Gate = Readonly<{
  step: StorageStep;
  resume: (outcome: StepOutcome) => void;
}>;

type StoreView = Readonly<{
  phase: Phase;
  awaiting: StorageStep | undefined;
  record: string | undefined;
  tables: boolean;
  faults: number;
}>;

export type StoreSimulation = Readonly<{
  // Starts an evicted object, which then awaits its presence read.
  activate: () => Promise<void>;
  // Delivers a call to a running object that awaits nothing.
  call: (kind: StoreCallKind) => Promise<void>;
  // Ends the paused storage call.
  step: (outcome: StepOutcome) => Promise<void>;
  evict: () => Promise<void>;
  view: () => StoreView;
  trace: () => Observation[];
}>;

class StorageFault extends Error {
  constructor(step: StorageStep) {
    super(`Injected ${step} fault`);
    this.name = "StorageFault";
  }
}

const RECORD = "https://stores.example/s1/";

export function simulateStore(): StoreSimulation {
  const storage: { record: string | undefined; tables: boolean } = {
    record: undefined,
    tables: false,
  };
  const observations: Observation[] = [];
  let shell: TestShell | undefined;
  let gate: Gate | undefined;
  const turn = handoff("The store shell");
  let inFlight: InFlight = "none";
  let answer: Answer = "none";
  let faults = 0;
  let opens = 0;

  function pause(step: StorageStep): Promise<StepOutcome> {
    return new Promise((resume) => {
      gate = { step, resume };
      turn.arrive();
    });
  }

  async function storageCall<T>(
    step: StorageStep,
    act: (outcome: StepOutcome) => T,
  ): Promise<T> {
    const outcome = await pause(step);
    gate = undefined;
    return act(outcome);
  }

  function refuse(step: StorageStep): never {
    throw new StorageFault(step);
  }

  const objectStorage: StoreStorage<string, string, string> = {
    hasRecord: () =>
      storageCall("presence", (outcome) =>
        outcome === "ok" ? storage.record !== undefined : refuse("presence"),
      ),
    readRecord: () =>
      storageCall("read", (outcome) =>
        outcome === "ok" && storage.record !== undefined ?
          storage.record
        : refuse("read"),
      ),
    openScope: (record) =>
      storageCall("open", (outcome) => {
        if (outcome !== "fault") storage.tables = true;
        if (outcome !== "ok") refuse("open");
        const scope = `${record}#${String(++opens)}`;
        return (request: string) => Promise.resolve(`${scope} ${request}`);
      }),
    writeRecord: (record) =>
      storageCall("write", (outcome) => {
        if (outcome !== "ok") refuse("write");
        storage.record = record;
      }),
    deleteAll: () =>
      storageCall("erase", () => {
        storage.record = undefined;
        storage.tables = false;
      }),
  };

  function phaseOf(object: TestShell | undefined): Phase {
    return object === undefined ? "down" : object.state().phase;
  }

  function snapshot(action: string): void {
    const state = shell?.state();
    observations.push({
      action,
      state: {
        phase: phaseOf(shell),
        trigger: state?.phase === "opening" ? state.trigger : "none",
        pc: gate?.step ?? "idle",
        call: inFlight,
        answer,
        record: storage.record !== undefined,
        tables: storage.tables,
      },
    });
  }

  // Runs until the shell pauses on a storage call or answers its call.
  async function advance(action: string, kick: () => void): Promise<void> {
    answer = "none";
    await turn.run(kick);
    snapshot(action);
  }

  function launch(kind: InFlight, answered: Promise<Answer>): void {
    inFlight = kind;
    answered.then((reply) => {
      inFlight = "none";
      answer = reply;
      turn.arrive();
    }, turn.fail);
  }

  function running(): TestShell {
    const current = requireDefined(shell, "The object is evicted");
    if (gate !== undefined || inFlight !== "none")
      throw new AppError("internal", "The object is busy");
    return current;
  }

  observations.push({
    state: {
      phase: "down",
      trigger: "none",
      pc: "idle",
      call: "none",
      answer: "none",
      record: false,
      tables: false,
      pending: "none",
      opened: false,
    },
  });

  return {
    activate: () => {
      if (shell !== undefined)
        throw new AppError("internal", "The object is running");
      const started = createStoreShell({
        storage: objectStorage,
        report: () => {
          faults += 1;
        },
      });
      shell = started;
      return advance("Activate", () => {
        launch(
          "start",
          started.start("start").then(() => "none" as const),
        );
      });
    },
    call: (kind) => {
      const current = running();
      return advance(callActions[kind], () => {
        switch (kind) {
          case "create":
            launch(kind, current.create(RECORD, kind));
            return;
          case "destroy":
            launch(kind, current.destroy(kind));
            return;
          case "request":
            launch(
              kind,
              current
                .request("GET", kind)
                .then((outcome) =>
                  outcome.kind === "served" ? "served" : outcome.reply,
                ),
            );
            return;
          default:
            assertNever(kind);
        }
      });
    },
    step: (outcome) => {
      const paused = requireDefined(gate, "No storage call is paused");
      return advance(stepActions[paused.step], () => {
        paused.resume(outcome);
      });
    },
    evict: () => {
      requireDefined(shell, "The object is already evicted");
      shell = undefined;
      gate = undefined;
      inFlight = "none";
      answer = "none";
      snapshot("Evict");
      return Promise.resolve();
    },
    view: () => ({
      phase: phaseOf(shell),
      awaiting: gate?.step,
      record: storage.record,
      tables: storage.tables,
      faults,
    }),
    trace: () => [...observations],
  };
}
