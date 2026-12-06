import { describe, expect, it } from "vitest";

import {
  type Fault,
  type Resource,
  resourceIdSchema,
  resourceSchema,
  revisionSchema,
} from "../../src/contracts.ts";
import {
  planResource,
  type ResourceCommand,
  type ResourcePlan,
} from "../../src/domain/resource-lifecycle.ts";
import type { PutGuards } from "../../src/store.ts";

type Body = 1 | 2;
type Slot = "absent" | "live" | "retired";
type Outcome = ResourcePlan["kind"] | Fault["code"];

const id = resourceIdSchema.parse("a");
const live = resourceSchema.parse({
  id: { id, rev: "r1" },
  type: "t",
  body: 1,
});
const retired = resourceSchema.parse({
  id: { id, rev: "r2" },
  type: "t",
  body: null,
  retired: true,
});
const currents: Readonly<Record<Slot, Resource | undefined>> = {
  absent: undefined,
  live,
  retired,
};

const guardCases = {
  none: {},
  "claims absent": { expect: { kind: "absent" } },
  "expects head": {
    expect: { kind: "revision", revision: revisionSchema.parse("r1") },
  },
  "expects tombstone": {
    expect: { kind: "revision", revision: revisionSchema.parse("r2") },
  },
  "expects stale": {
    expect: { kind: "revision", revision: revisionSchema.parse("r0") },
  },
  "requires body 1": {
    precondition: [{ kind: "compare", field: ["body"], op: "eq", value: 1 }],
  },
  "requires body 2": {
    precondition: [{ kind: "compare", field: ["body"], op: "eq", value: 2 }],
  },
} as const satisfies Readonly<Record<string, PutGuards>>;

function writeGuards(guards: PutGuards) {
  const { expect: expected, precondition } = guards;
  if (expected?.kind === "absent") return undefined;
  return {
    ...(expected === undefined ? {} : { expect: expected }),
    ...(precondition === undefined ? {} : { precondition }),
  };
}

function commands(): ReadonlyArray<Readonly<[string, ResourceCommand]>> {
  const result: Readonly<[string, ResourceCommand]>[] = [];
  for (const body of [1, 2] as const) {
    const resource = { type: "t", body };
    result.push([`create ${String(body)}`, { kind: "create", resource }]);
    for (const [name, guards] of Object.entries(guardCases)) {
      result.push([
        `put ${String(body)} ${name}`,
        { kind: "put", resource, guards },
      ]);
      const guarded = writeGuards(guards);
      if (guarded === undefined) continue;
      const patch = [{ op: "replace", path: "/body", value: body }] as const;
      result.push([
        `patch ${String(body)} ${name}`,
        { kind: "patch", patch, guards: guarded },
      ]);
      if (body === 1) {
        for (const mode of ["commit", "dry-run"] as const) {
          result.push([
            `delete ${mode} ${name}`,
            { kind: "delete", guards: guarded, mode },
          ]);
        }
      }
    }
  }
  return result;
}

function head(slot: Slot): Readonly<{ rev?: string; body: Body | 0 }> {
  switch (slot) {
    case "absent":
      return { body: 0 };
    case "live":
      return { rev: "r1", body: 1 };
    case "retired":
      return { rev: "r2", body: 0 };
  }
}

// A transcription of the `Create` and `Guarded` actions in specs/ResourceLifecycle.tla.
function specified(slot: Slot, command: ResourceCommand): Outcome {
  const { rev, body } = head(slot);
  if (command.kind === "create")
    return slot === "absent" ? "write" : "identity-taken";
  const { expect: expected, precondition } = command.guards;
  const condition = precondition?.[0];
  const edit = command.kind === "patch" ? command.patch[0] : undefined;
  const value =
    command.kind === "put" ? command.resource.body
    : edit?.op === "replace" ? edit.value
    : 0;
  if (expected?.kind === "absent" && slot !== "absent") return "identity-taken";
  if (command.kind !== "put" && slot === "absent") return "resource-not-found";
  if (command.kind !== "delete" && slot === "retired") return "resource-erased";
  if (expected?.kind === "revision" && expected.revision !== rev)
    return "revision-mismatch";
  if (
    condition?.kind === "compare" &&
    (slot === "absent" || body !== condition.value)
  )
    return "precondition-failed";
  if (command.kind === "delete") {
    if (command.mode === "dry-run") return "preview";
    return slot === "retired" ? "unchanged" : "retire";
  }
  return slot !== "absent" && body === value ? "unchanged" : "write";
}

function outcome(plan: ReturnType<typeof planResource>): Outcome {
  return plan.ok ? plan.value.kind : plan.error.code;
}

describe("the resource plan", () => {
  it("decides every slot and command as the TLA+ model does, without mutating input", () => {
    const covered = new Set<Outcome>();
    const all = commands();
    expect(all).toHaveLength(40);
    for (const slot of ["absent", "live", "retired"] as const) {
      const current = currents[slot];
      for (const [name, command] of all) {
        const frozen = Object.freeze({ ...command });
        const plan = planResource(
          Object.freeze({ id, current, command: frozen }),
        );
        expect(`${slot} × ${name}: ${outcome(plan)}`).toBe(
          `${slot} × ${name}: ${specified(slot, command)}`,
        );
        expect(frozen).toEqual(command);
        expect(currents[slot]).toBe(current);
        covered.add(outcome(plan));
      }
    }
    const reserved = planResource({
      id: resourceIdSchema.parse("sys/capabilities"),
      current: undefined,
      command: { kind: "create", resource: { type: "t", body: 1 } },
    });
    covered.add(outcome(reserved));
    expect([...covered].toSorted()).toEqual(
      [
        "unchanged",
        "preview",
        "write",
        "retire",
        "identity-taken",
        "resource-not-found",
        "resource-erased",
        "revision-mismatch",
        "precondition-failed",
        "invalid-parameter",
      ].toSorted(),
    );
  });

  it("carries the planned representation on every effective plan", () => {
    const put = (current: Resource | undefined, body: Body) =>
      planResource({
        id,
        current,
        command: { kind: "put", resource: { type: "t", body }, guards: {} },
      });
    const remove = planResource({
      id,
      current: live,
      command: { kind: "delete", guards: {}, mode: "commit" },
    });
    expect(put(undefined, 2)).toEqual({
      ok: true,
      value: { kind: "write", writable: { type: "t", body: 2 } },
    });
    expect(put(live, 1)).toEqual({
      ok: true,
      value: { kind: "unchanged", resource: live },
    });
    expect(remove).toEqual({
      ok: true,
      value: { kind: "retire", resource: live },
    });
    expect(
      planResource({
        id,
        current: retired,
        command: { kind: "delete", guards: {}, mode: "commit" },
      }),
    ).toEqual({ ok: true, value: { kind: "unchanged", resource: retired } });
  });
});
