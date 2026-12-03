import fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  type IntrinsicEffect,
  type IntrinsicEvent,
  type IntrinsicState,
  intrinsicStateAt,
  intrinsicStateSchema,
  type IntrinsicTransition,
  transitionIntrinsic,
} from "../../src/domain/intrinsic-lifecycle.ts";
import { propertyRuns } from "./property-budget.ts";

const statesByPhase: Readonly<Record<IntrinsicState["phase"], IntrinsicState>> =
  {
    absent: { phase: "absent" },
    active: { phase: "active", descriptorRevision: "r1" },
    ended: { phase: "ended" },
  };

const eventsByCase: Readonly<Record<string, IntrinsicEvent>> = {
  "activate same": { kind: "activate", descriptorRevision: "r1" },
  "activate other": { kind: "activate", descriptorRevision: "r2" },
  withdraw: { kind: "withdraw" },
};

const activeR1 = { phase: "active", descriptorRevision: "r1" } as const;
const activeR2 = { phase: "active", descriptorRevision: "r2" } as const;

const expected: Readonly<
  Record<
    IntrinsicState["phase"],
    Readonly<Record<keyof typeof eventsByCase, IntrinsicTransition>>
  >
> = {
  absent: {
    "activate same": {
      next: activeR1,
      effects: [
        { kind: "register" },
        { kind: "append", descriptorRevision: "r1" },
      ],
    },
    "activate other": {
      next: activeR2,
      effects: [
        { kind: "register" },
        { kind: "append", descriptorRevision: "r2" },
      ],
    },
    withdraw: { next: { phase: "absent" }, effects: [] },
  },
  active: {
    "activate same": { next: activeR1, effects: [{ kind: "verify" }] },
    "activate other": {
      next: activeR2,
      effects: [{ kind: "end" }, { kind: "append", descriptorRevision: "r2" }],
    },
    withdraw: { next: { phase: "ended" }, effects: [{ kind: "end" }] },
  },
  ended: {
    "activate same": {
      next: activeR1,
      effects: [{ kind: "append", descriptorRevision: "r1" }],
    },
    "activate other": {
      next: activeR2,
      effects: [{ kind: "append", descriptorRevision: "r2" }],
    },
    withdraw: { next: { phase: "ended" }, effects: [] },
  },
};

const eventArbitrary: fc.Arbitrary<IntrinsicEvent> = fc.oneof(
  fc.constant({ kind: "withdraw" } as const),
  fc
    .constantFrom("r1", "r2", "r3")
    .map(
      (descriptorRevision) =>
        ({ kind: "activate", descriptorRevision }) as const,
    ),
);

describe("the intrinsic descriptor lifecycle", () => {
  it("maps every state and event to its next state and ordered storage effects without mutating input", () => {
    const covered = new Set<IntrinsicEffect["kind"]>();
    for (const [phase, state] of Object.entries(statesByPhase)) {
      for (const [name, event] of Object.entries(eventsByCase)) {
        const frozenState = Object.freeze({ ...state });
        const frozenEvent = Object.freeze({ ...event });
        const transition = transitionIntrinsic(frozenState, frozenEvent);
        expect(transition, `${phase} × ${name}`).toEqual(
          expected[state.phase][name],
        );
        expect(frozenState).toEqual(state);
        expect(frozenEvent).toEqual(event);
        expect(intrinsicStateSchema.safeParse(transition.next).success).toBe(
          true,
        );
        for (const effect of transition.effects) covered.add(effect.kind);
      }
    }
    const allEffects: Readonly<Record<IntrinsicEffect["kind"], true>> = {
      verify: true,
      register: true,
      end: true,
      append: true,
    };
    expect([...covered].toSorted()).toEqual(Object.keys(allEffects).toSorted());
  });

  it("reads the phase at a cut from the latest stored revision", () => {
    expect(intrinsicStateAt(undefined, 3)).toEqual({ phase: "absent" });
    expect(intrinsicStateAt({ descriptorRevision: "r1" }, 3)).toEqual(activeR1);
    expect(
      intrinsicStateAt({ descriptorRevision: "r1", endedAt: 4 }, 3),
    ).toEqual(activeR1);
    expect(
      intrinsicStateAt({ descriptorRevision: "r1", endedAt: 3 }, 3),
    ).toEqual({ phase: "ended" });
  });

  it("registers an identity once and ends only an active revision across any configuration history", () => {
    fc.assert(
      fc.property(fc.array(eventArbitrary, { maxLength: 20 }), (events) => {
        let state: IntrinsicState = { phase: "absent" };
        let registrations = 0;
        for (const event of events) {
          const { next, effects } = transitionIntrinsic(state, event);
          const kinds = effects.map((effect) => effect.kind);
          registrations += kinds.filter((kind) => kind === "register").length;
          expect(kinds.includes("end")).toBe(
            state.phase === "active" &&
              (event.kind === "withdraw" ||
                event.descriptorRevision !== state.descriptorRevision),
          );
          expect(next.phase).toBe(
            event.kind === "activate" ? "active"
            : state.phase === "absent" ? "absent"
            : "ended",
          );
          state = next;
        }
        expect(registrations).toBe(
          events.some((event) => event.kind === "activate") ? 1 : 0,
        );
      }),
      { numRuns: propertyRuns({ ci: 100, local: 200 }) },
    );
  });
});
