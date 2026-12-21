import {
  type Fault,
  type JsonValue,
  type LiveResource,
  resourceRefSchema,
} from "../../contracts.ts";
import {
  type ComputedView,
  inverseOf,
  isInstance,
  refTo,
} from "../../domain/computed.ts";
import { memberOf } from "../../domain/json.ts";
import type { ComputedProperties } from "../../domain/packages/extension.ts";
import { localTarget } from "../../domain/references.ts";
import { err, ok, type Result } from "../../result.ts";
import { CONSTRAINT, MEMORY } from "./types.ts";

const SUCCESSOR = "supersededBy";

function successorOf({ body }: LiveResource): string | undefined {
  const reference = resourceRefSchema.safeParse(memberOf(body, SUCCESSOR));
  return reference.success ? localTarget(reference.data) : undefined;
}

// The terminal Memory of the replacement chain. A pin can name a successor that
// has since been retired, and no earlier Memory may stand in for the end.
function terminal(
  memory: LiveResource,
  view: ComputedView,
): Result<JsonValue, Fault> {
  const broken = (detail: string): Result<never, Fault> =>
    err({
      code: "referential-integrity",
      detail: `current of ${memory.id.id} cannot be read: ${detail}`,
    });
  const seen = new Set([memory.id.id]);
  let last = memory;
  for (
    let next = successorOf(memory);
    next !== undefined;
    next = successorOf(last)
  ) {
    if (seen.has(next)) return broken("its successors form a cycle");
    seen.add(next);
    const found = view.resource(next);
    if (found === undefined || !isInstance(view, found, MEMORY))
      return broken(`its successor ${next} is unavailable`);
    last = found;
  }
  return ok(refTo(last.id.id));
}

export const memoryComputed: ComputedProperties = {
  Memory: {
    supersedes: inverseOf(MEMORY, SUCCESSOR),
    isSuperseded: ({ body }) => ok(memberOf(body, SUCCESSOR) !== undefined),
    current: terminal,
  },
  Constraint: {
    requiredBy: inverseOf(CONSTRAINT, "requirements"),
    subrequirements: inverseOf(CONSTRAINT, "subrequirementOf"),
  },
};
