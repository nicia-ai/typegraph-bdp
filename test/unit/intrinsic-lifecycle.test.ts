import fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  INTRINSIC_REFUSALS,
  intrinsicDescriptors,
  type IntrinsicEffect,
  type IntrinsicEvent,
  type IntrinsicRefusal,
  type IntrinsicState,
  intrinsicStateAt,
  intrinsicStateSchema,
  type IntrinsicTransition,
  transitionIntrinsic,
  type VersionedIntrinsic,
} from "../../src/domain/intrinsic-lifecycle.ts";
import { err, ok, type Result } from "../../src/result.ts";
import { propertyRuns } from "./property-budget.ts";

function descriptor(rev: string, enabled = true): VersionedIntrinsic {
  return intrinsicDescriptors({
    capabilities: {
      id: { id: "sys/capabilities", rev },
      type: "capabilities",
      storageClass: "intrinsic",
      body: { rev, enabled },
    },
  }).capabilities;
}

function restored(stored: VersionedIntrinsic, rev: string): VersionedIntrinsic {
  return { ...stored, id: { ...stored.id, rev } };
}

const r1 = descriptor("r1");
const r2 = descriptor("r2");
const r1Fresh = restored(r1, "fresh");
const activeR1 = {
  phase: "active",
  descriptorRevision: "r1",
  resource: r1,
} as const;

const statesByPhase: Readonly<Record<IntrinsicState["phase"], IntrinsicState>> =
  {
    absent: { phase: "absent" },
    active: activeR1,
    ended: { phase: "ended" },
  };

const eventNames = [
  "activate new",
  "activate stored",
  "activate conflicting",
  "withdraw",
] as const;

const eventsByCase: Readonly<
  Record<(typeof eventNames)[number], IntrinsicEvent>
> = {
  "activate new": {
    kind: "activate",
    descriptor: r2,
    earlier: undefined,
    freshRevision: "fresh",
  },
  "activate stored": {
    kind: "activate",
    descriptor: r1,
    earlier: r1,
    freshRevision: "fresh",
  },
  "activate conflicting": {
    kind: "activate",
    descriptor: descriptor("r1", false),
    earlier: r1,
    freshRevision: "fresh",
  },
  withdraw: { kind: "withdraw" },
};

type Step = Result<IntrinsicTransition, IntrinsicRefusal>;
const conflict: Step = err({ code: "revision-conflict" });
const appendR2 = {
  kind: "append",
  descriptorRevision: "r2",
  resource: r2,
} as const;
const appendR1Fresh = {
  kind: "append",
  descriptorRevision: "r1",
  resource: r1Fresh,
} as const;
const nextR2 = {
  phase: "active",
  descriptorRevision: "r2",
  resource: r2,
} as const;
const nextR1Fresh = {
  phase: "active",
  descriptorRevision: "r1",
  resource: r1Fresh,
} as const;

const expected: Readonly<
  Record<
    IntrinsicState["phase"],
    Readonly<Record<(typeof eventNames)[number], Step>>
  >
> = {
  absent: {
    "activate new": ok({
      next: nextR2,
      effects: [{ kind: "register" }, appendR2],
    }),
    "activate stored": ok({
      next: nextR1Fresh,
      effects: [{ kind: "register" }, appendR1Fresh],
    }),
    "activate conflicting": conflict,
    withdraw: ok({ next: { phase: "absent" }, effects: [] }),
  },
  active: {
    "activate new": ok({
      next: nextR2,
      effects: [{ kind: "end", revision: "r1" }, appendR2],
    }),
    "activate stored": ok({ next: activeR1, effects: [] }),
    "activate conflicting": conflict,
    withdraw: ok({
      next: { phase: "ended" },
      effects: [{ kind: "end", revision: "r1" }],
    }),
  },
  ended: {
    "activate new": ok({ next: nextR2, effects: [appendR2] }),
    "activate stored": ok({ next: nextR1Fresh, effects: [appendR1Fresh] }),
    "activate conflicting": conflict,
    withdraw: ok({ next: { phase: "ended" }, effects: [] }),
  },
};

describe("the intrinsic descriptor lifecycle", () => {
  it("maps every state and event to its next state and ordered storage effects without mutating input", () => {
    const effects = new Set<IntrinsicEffect["kind"]>();
    const refusals = new Set<IntrinsicRefusal["code"]>();
    for (const [phase, state] of Object.entries(statesByPhase)) {
      for (const name of eventNames) {
        const event = eventsByCase[name];
        const frozenState = Object.freeze({ ...state });
        const frozenEvent = Object.freeze({ ...event });
        const step = transitionIntrinsic(frozenState, frozenEvent);
        expect(step, `${phase} × ${name}`).toEqual(expected[state.phase][name]);
        expect(frozenState).toEqual(state);
        expect(frozenEvent).toEqual(event);
        if (!step.ok) {
          refusals.add(step.error.code);
          continue;
        }
        expect(intrinsicStateSchema.safeParse(step.value.next).success).toBe(
          true,
        );
        for (const effect of step.value.effects) effects.add(effect.kind);
      }
    }
    const allEffects: Readonly<Record<IntrinsicEffect["kind"], true>> = {
      register: true,
      end: true,
      append: true,
    };
    expect([...effects].toSorted()).toEqual(Object.keys(allEffects).toSorted());
    expect([...refusals].toSorted()).toEqual(
      [...INTRINSIC_REFUSALS].toSorted(),
    );
  });

  it("refuses descriptors that are partial, unversioned, or not intrinsic", () => {
    const capabilities = {
      id: { id: "sys/capabilities", rev: "r1" },
      type: "capabilities",
      storageClass: "intrinsic",
      body: {},
    };
    const refused = [
      {},
      {
        capabilities: { ...capabilities, id: { id: "sys/changes", rev: "r1" } },
      },
      {
        capabilities: {
          ...capabilities,
          id: { id: "sys/capabilities", rev: "r1" },
        },
        changes: { ...capabilities, id: { id: "sys/changes", rev: "r1" } },
      },
      { capabilities: { ...capabilities, id: { id: "sys/capabilities" } } },
      { capabilities: { ...capabilities, storageClass: "durable" } },
      {
        capabilities: {
          ...capabilities,
          id: { id: "sys/capabilities", rev: "r1", scope: "uri" },
        },
      },
      { capabilities: { ...capabilities, retired: true, body: null } },
      { capabilities, other: capabilities },
    ];
    for (const input of refused) {
      expect(() => intrinsicDescriptors(input)).toThrow(
        "Invalid intrinsic descriptors",
      );
    }
    expect(intrinsicDescriptors({ capabilities }).capabilities.id.rev).toBe(
      "r1",
    );
  });

  it("reads the phase at a cut from the latest stored revision", () => {
    const stored = { descriptorRevision: "r1", resource: r1 };
    expect(intrinsicStateAt(undefined, 3)).toEqual({ phase: "absent" });
    expect(intrinsicStateAt(stored, 3)).toEqual(activeR1);
    expect(intrinsicStateAt({ ...stored, endedAt: 4 }, 3)).toEqual(activeR1);
    expect(intrinsicStateAt({ ...stored, endedAt: 3 }, 3)).toEqual({
      phase: "ended",
    });
  });

  it("registers once, ends only the stored active revision, and never rebinds a pinned token across any configuration history", () => {
    const configuration = fc.option(
      fc.record({
        rev: fc.constantFrom("r1", "r2", "r3"),
        enabled: fc.boolean(),
      }),
      { nil: undefined },
    );
    fc.assert(
      fc.property(fc.array(configuration, { maxLength: 20 }), (history) => {
        const pinned = new Map<string, VersionedIntrinsic>();
        let state: IntrinsicState = { phase: "absent" };
        let registrations = 0;
        for (const [index, configured] of history.entries()) {
          const event: IntrinsicEvent =
            configured === undefined ?
              { kind: "withdraw" }
            : {
                kind: "activate",
                descriptor: descriptor(configured.rev, configured.enabled),
                earlier: pinned.get(configured.rev),
                freshRevision: `fresh-${String(index)}`,
              };
          const step = transitionIntrinsic(state, event);
          const first =
            event.kind === "activate" ?
              pinned.get(event.descriptor.id.rev)
            : undefined;
          const conflicting =
            event.kind === "activate" &&
            first !== undefined &&
            JSON.stringify(first.body) !==
              JSON.stringify(event.descriptor.body);
          expect(step.ok).toBe(!conflicting);
          if (!step.ok) continue;
          const { next, effects } = step.value;
          const active = state.phase === "active" ? state : undefined;
          const replaces =
            event.kind === "withdraw" ||
            event.descriptor.id.rev !== active?.descriptorRevision;
          const appended = effects.flatMap((effect) =>
            effect.kind === "append" ? [effect] : [],
          );
          registrations += effects.filter(
            (effect) => effect.kind === "register",
          ).length;
          expect(
            effects.flatMap((effect) =>
              effect.kind === "end" ? [effect.revision] : [],
            ),
          ).toEqual(
            active !== undefined && replaces ? [active.resource.id.rev] : [],
          );
          expect(
            appended.filter(({ resource }) => pinned.has(resource.id.rev)),
          ).toEqual([]);
          expect(
            appended.map(({ descriptorRevision, resource }) => ({
              phase: "active",
              descriptorRevision,
              resource,
            })),
          ).toEqual(event.kind === "activate" && replaces ? [next] : []);
          for (const { resource } of appended)
            pinned.set(resource.id.rev, resource);
          expect(next.phase).toBe(
            event.kind === "activate" ? "active"
            : state.phase === "absent" ? "absent"
            : "ended",
          );
          state = next;
        }
        expect(registrations).toBe(state.phase === "absent" ? 0 : 1);
      }),
      { numRuns: propertyRuns({ ci: 100, local: 200 }) },
    );
  });
});
