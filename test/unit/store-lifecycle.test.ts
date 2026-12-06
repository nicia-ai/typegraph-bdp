import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  STORE_EVENTS,
  STORE_PHASES,
  STORE_REFUSALS,
  STORE_REPLIES,
  type StoreEffect,
  type StoreEvent,
  type StoreEventKind,
  type StoreRefusalCode,
  type StoreReply,
  type StoreState,
  storeStateSchema,
  type StoreStep,
  transitionStore,
} from "../../src/domain/store-lifecycle.ts";

// A handle stands in for the open scope's request handler.
type Handle = string;
const stateSchema = storeStateSchema(z.string());

const states = [
  ["starting", { phase: "starting" }],
  ["absent", { phase: "absent" }],
  ["opening for start", { phase: "opening", trigger: "start" }],
  ["opening for create", { phase: "opening", trigger: "create" }],
  ["opening for request", { phase: "opening", trigger: "request" }],
  ["open", { phase: "open", handle: "h1" }],
  ["failed", { phase: "failed" }],
] as const satisfies ReadonlyArray<readonly [string, StoreState<Handle>]>;
type StateName = (typeof states)[number][0];

const events = [
  ["started with a record", { kind: "started", record: "stored" }],
  ["started without one", { kind: "started", record: "none" }],
  ["create", { kind: "create" }],
  ["opened", { kind: "opened", handle: "h2" }],
  ["open-failed", { kind: "open-failed" }],
  ["request", { kind: "request" }],
  ["destroy", { kind: "destroy" }],
] as const satisfies ReadonlyArray<readonly [string, StoreEvent<Handle>]>;
type EventName = (typeof events)[number][0];

const absent = { phase: "absent" } as const;
const failed = { phase: "failed" } as const;
const openH1 = { phase: "open", handle: "h1" } as const;
const openH2 = { phase: "open", handle: "h2" } as const;
const erase = { kind: "erase" } as const;
const openStored = { kind: "open-stored" } as const;
const reply = (answer: StoreReply) =>
  ({ kind: "reply", reply: answer }) as const;

const go = (
  next: StoreState<Handle>,
  ...effects: ReadonlyArray<StoreEffect<Handle>>
): StoreStep<Handle> => ({ ok: true, value: { next, effects } });
type Cell = (
  state: StoreState<Handle>,
  event: StoreEvent<Handle>,
) => StoreStep<Handle>;
const no =
  (code: StoreRefusalCode): Cell =>
  (state, event) => ({
    ok: false,
    error: { code, phase: state.phase, event: event.kind },
  });
const notStarted = no("not-started");
const alreadyStarted = no("already-started");
const alreadyExists = no("already-exists");
const busy = no("opening");
const notOpening = no("not-opening");

// Every phase and every event, with the one outcome each pair has.
const expected: Readonly<Record<StateName, Readonly<Record<EventName, Cell>>>> =
  {
    starting: {
      "started with a record": () =>
        go({ phase: "opening", trigger: "start" }, openStored),
      "started without one": () => go(absent, erase),
      create: notStarted,
      opened: notOpening,
      "open-failed": notOpening,
      request: notStarted,
      destroy: notStarted,
    },
    absent: {
      "started with a record": alreadyStarted,
      "started without one": alreadyStarted,
      create: () =>
        go({ phase: "opening", trigger: "create" }, { kind: "open-new" }),
      opened: notOpening,
      "open-failed": notOpening,
      request: () => go(absent, reply("missing")),
      destroy: () => go(absent, reply("missing")),
    },
    "opening for start": {
      "started with a record": alreadyStarted,
      "started without one": alreadyStarted,
      create: busy,
      opened: () => go(openH2),
      "open-failed": () => go(failed),
      request: busy,
      destroy: busy,
    },
    "opening for create": {
      "started with a record": alreadyStarted,
      "started without one": alreadyStarted,
      create: busy,
      opened: () => go(openH2, reply("created")),
      "open-failed": () => go(absent, erase, reply("unavailable")),
      request: busy,
      destroy: busy,
    },
    "opening for request": {
      "started with a record": alreadyStarted,
      "started without one": alreadyStarted,
      create: busy,
      opened: () => go(openH2, { kind: "serve", handle: "h2" }),
      "open-failed": () => go(failed, reply("unavailable")),
      request: busy,
      destroy: busy,
    },
    open: {
      "started with a record": alreadyStarted,
      "started without one": alreadyStarted,
      create: alreadyExists,
      opened: notOpening,
      "open-failed": notOpening,
      request: () => go(openH1, { kind: "serve", handle: "h1" }),
      destroy: () => go(absent, erase, reply("deleted")),
    },
    failed: {
      "started with a record": alreadyStarted,
      "started without one": alreadyStarted,
      create: () => go(failed, reply("unavailable")),
      opened: notOpening,
      "open-failed": notOpening,
      request: () => go({ phase: "opening", trigger: "request" }, openStored),
      destroy: () => go(absent, erase, reply("deleted")),
    },
  };

const isTerminal = (effect: StoreEffect<Handle>): boolean =>
  effect.kind !== "erase";

describe("the store lifecycle", () => {
  it("maps every phase and event to its one outcome, purely, with every refusal reachable", () => {
    const refusals = new Set<StoreRefusalCode>();
    const effects = new Set<StoreEffect<Handle>["kind"]>();
    const replies = new Set<StoreReply>();
    const eventKinds = new Set<StoreEventKind>();
    for (const [stateName, state] of states) {
      for (const [eventName, event] of events) {
        const frozenState = Object.freeze({ ...state });
        const frozenEvent = Object.freeze({ ...event });
        const step = transitionStore<Handle>(frozenState, frozenEvent);
        expect(step, `${stateName} × ${eventName}`).toStrictEqual(
          expected[stateName][eventName](state, event),
        );
        expect(frozenState, `${stateName} × ${eventName}`).toStrictEqual(state);
        expect(frozenEvent, `${stateName} × ${eventName}`).toStrictEqual(event);
        expect(
          transitionStore<Handle>(state, event),
          `${stateName} × ${eventName}`,
        ).toStrictEqual(step);
        eventKinds.add(event.kind);
        if (!step.ok) {
          refusals.add(step.error.code);
          continue;
        }
        expect(
          stateSchema.safeParse(step.value.next).success,
          `${stateName} × ${eventName}`,
        ).toBe(true);
        // Only the last effect may open, serve, or reply.
        expect(
          step.value.effects.slice(0, -1).filter(isTerminal),
          `${stateName} × ${eventName}`,
        ).toStrictEqual([]);
        for (const effect of step.value.effects) {
          effects.add(effect.kind);
          if (effect.kind === "reply") replies.add(effect.reply);
        }
      }
    }
    expect(
      [...new Set(states.map(([, state]) => state.phase))].toSorted(),
    ).toStrictEqual([...STORE_PHASES].toSorted());
    expect([...eventKinds].toSorted()).toStrictEqual(
      [...STORE_EVENTS].toSorted(),
    );
    expect([...refusals].toSorted()).toStrictEqual(
      [...STORE_REFUSALS].toSorted(),
    );
    expect([...replies].toSorted()).toStrictEqual(
      [...STORE_REPLIES].toSorted(),
    );
    const allEffects: Readonly<Record<StoreEffect<Handle>["kind"], true>> = {
      "open-stored": true,
      "open-new": true,
      erase: true,
      serve: true,
      reply: true,
    };
    expect([...effects].toSorted()).toStrictEqual(
      Object.keys(allEffects).toSorted(),
    );
    for (const [stateName, state] of states)
      expect(stateSchema.safeParse(state).success, `state ${stateName}`).toBe(
        true,
      );
  });

  it("refuses a state outside the lifecycle", () => {
    for (const invalid of [
      { phase: "opening" },
      { phase: "opening", trigger: "destroy" },
      { phase: "open" },
      { phase: "absent", handle: "h1" },
      { phase: "deleted" },
    ])
      expect(
        stateSchema.safeParse(invalid).success,
        `state ${JSON.stringify(invalid)}`,
      ).toBe(false);
  });
});
