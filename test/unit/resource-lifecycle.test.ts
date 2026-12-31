import { describe, expect, it } from "vitest";

import {
  type LiveResource,
  type Resource,
  resourceSchema,
} from "../../src/contracts.ts";
import {
  LIFECYCLE_REFUSALS,
  planTransition,
  type ResourceCommand,
  type ResourceTransition,
  type WriteGuards,
} from "../../src/domain/resource-lifecycle.ts";

type Slot = "absent" | "live" | "retired";
type Outcome = ResourceTransition["kind"] | (typeof LIFECYCLE_REFUSALS)[number];

const HEAD_REVISION = "r1";
const LIVE_BODY = 1;
const currents: Readonly<Record<Slot, Resource | undefined>> = {
  absent: undefined,
  live: resourceSchema.parse({
    id: { id: "a", rev: HEAD_REVISION },
    type: "t",
    body: LIVE_BODY,
  }),
  retired: resourceSchema.parse({
    id: { id: "a", rev: HEAD_REVISION },
    type: "t",
    body: null,
    retired: true,
  }),
};

const bodyIs =
  (body: number) =>
  (resource: LiveResource): boolean =>
    resource.body === body;

// Each revision guard beside each precondition, with whether it holds of the
// current state.
const revisionGuards = [
  { name: "any revision", holds: true, guards: {} },
  { name: "the head", holds: true, guards: { ifRevision: HEAD_REVISION } },
  { name: "a stale head", holds: false, guards: { ifRevision: "r0" } },
] as const satisfies ReadonlyArray<GuardCase>;
const preconditions = [
  { name: "any body", holds: true, guards: {} },
  { name: "its body", holds: true, guards: { precondition: bodyIs(1) } },
  { name: "another body", holds: false, guards: { precondition: bodyIs(2) } },
] as const satisfies ReadonlyArray<GuardCase>;
type GuardCase = Readonly<{
  name: string;
  holds: boolean;
  guards: WriteGuards;
}>;

type Specified = Readonly<{
  name: string;
  command: ResourceCommand;
  outcomes: Readonly<Record<Slot, Outcome>>;
}>;

// A transcription of `Create`, `Update` and `Delete` in
// specs/ResourceLifecycle.tla.
function specified(): ReadonlyArray<Specified> {
  const guarded = revisionGuards.flatMap((revision) =>
    preconditions.map((precondition) => ({
      name: `${revision.name} and ${precondition.name}`,
      guards: { ...revision.guards, ...precondition.guards },
      unguarded:
        Object.keys({ ...revision.guards, ...precondition.guards }).length ===
        0,
      refusal:
        !revision.holds ? ("revision-mismatch" as const)
        : !precondition.holds ? ("precondition-failed" as const)
        : undefined,
    })),
  );
  return [
    {
      name: "create",
      command: { kind: "create" },
      outcomes: {
        absent: "create",
        live: "identity-taken",
        retired: "identity-taken",
      },
    },
    ...guarded.flatMap(({ name, guards, unguarded, refusal }) => [
      ...(["refuse", "upsert", "require"] as const).map((absent) => {
        const upserts = absent !== "refuse" && unguarded;
        // A revival can require the retirement it has seen.
        const revives = absent !== "refuse" && !("precondition" in guards);
        return {
          name: `update, ${absent}, if ${name}`,
          command: { kind: "update", guards, absent } as const,
          outcomes: {
            absent: upserts ? "create" : "resource-not-found",
            live:
              absent === "require" ?
                "precondition-failed"
              : (refusal ?? "update"),
            retired: revives ? (refusal ?? "revive") : "resource-retired",
          } as const,
        };
      }),
      {
        name: `delete, if ${name}`,
        command: { kind: "delete", guards } as const,
        outcomes: {
          absent: "resource-not-found",
          live: refusal ?? "retire",
          retired: "resource-retired",
        } as const,
      },
    ]),
  ];
}

const outcomeOf = (plan: ReturnType<typeof planTransition>): Outcome =>
  plan.ok ? plan.value.kind : plan.error.code;

describe("the resource transition", () => {
  it("decides every state and command as the TLA+ model does, without mutating input", () => {
    const covered = new Set<Outcome>();
    const commands = specified();
    expect(commands).toHaveLength(1 + 9 * 4);
    for (const { name, command, outcomes } of commands)
      for (const slot of ["absent", "live", "retired"] as const) {
        const current = currents[slot];
        const before = JSON.stringify(current);
        const plan = planTransition(current, Object.freeze(command));
        expect(`${slot} × ${name}: ${outcomeOf(plan)}`).toBe(
          `${slot} × ${name}: ${outcomes[slot]}`,
        );
        expect(JSON.stringify(current)).toBe(before);
        covered.add(outcomeOf(plan));
      }
    expect([...covered].toSorted()).toStrictEqual(
      [
        "create",
        "revive",
        "update",
        "retire",
        ...LIFECYCLE_REFUSALS,
      ].toSorted(),
    );
  });

  it("carries the resource each transition starts from", () => {
    const guards = {};
    const upsert = { kind: "update", guards, absent: "upsert" } as const;
    expect(planTransition(currents.live, upsert)).toStrictEqual({
      ok: true,
      value: { kind: "update", current: currents.live },
    });
    expect(planTransition(currents.retired, upsert)).toStrictEqual({
      ok: true,
      value: { kind: "revive", retired: currents.retired },
    });
    expect(
      planTransition(currents.live, { kind: "delete", guards }),
    ).toStrictEqual({
      ok: true,
      value: { kind: "retire", current: currents.live },
    });
  });
});
