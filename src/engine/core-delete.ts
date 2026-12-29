import { createHash } from "node:crypto";

import {
  type Fault,
  type JsonValue,
  type LiveResource,
  type Metadata,
} from "../contracts.ts";
import {
  type DeleteArguments,
  deleteArgumentsSchema,
} from "../contracts/calls.ts";
import { compareCodeUnits } from "../domain/compare.ts";
import { invalid, refuse } from "../domain/fault.ts";
import { toJson } from "../domain/json.ts";
import { definitionOf } from "../domain/packages/resolution.ts";
import { planTransition } from "../domain/resource-lifecycle.ts";
import { parseWith } from "../parsing.ts";
import { err, ok, type Result } from "../result.ts";
import { checkWritable, type PlannedWrite } from "./core-writes.ts";
import { retirementFault, retirementSet } from "./graph-policy.ts";
import { compileGuards } from "./guards.ts";
import { nextState, type Workspace } from "./workspace.ts";

// Core's delete over a workspace.

export async function planDelete(
  workspace: Workspace,
  args: Metadata,
): Promise<Result<PlannedWrite, Fault>> {
  const parsed = parseWith(deleteArgumentsSchema, args);
  if (!parsed.ok) return invalid(parsed.error);
  const id = checkWritable(parsed.value.target.id);
  if (!id.ok) return id;
  const head = await workspace.head(id.value);
  const guards = await compileGuards(workspace, {
    args: parsed.value,
    current: head,
  });
  if (!guards.ok) return guards;
  const transition = planTransition(head, {
    kind: "delete",
    guards: guards.value,
  });
  if (!transition.ok) return transition;
  if (transition.value.kind !== "retire")
    return invalid("A deletion needs a live resource");
  const { current } = transition.value;
  return ok({
    action: "delete",
    definition: definitionOf(workspace.catalog, current),
    arguments: args,
    proceed: (final) => {
      const supplied = parseWith(deleteArgumentsSchema, final);
      return supplied.ok ?
          retireResource(workspace, { current, args: supplied.value })
        : Promise.resolve(invalid(supplied.error));
    },
  });
}

// Retires a resource with everything a package says goes with it, once the
// caller accepts more than the resource it named.
async function retireResource(
  workspace: Workspace,
  input: Readonly<{ current: LiveResource; args: DeleteArguments }>,
): Promise<Result<JsonValue, Fault>> {
  const { current, args } = input;
  const { cascade = false, dryRun = false } = args;
  const affected = await retirementSet(workspace, current);
  if (!affected.ok) return affected;
  const fault = await retirementFault(workspace, affected.value);
  if (fault !== undefined) return err(fault);
  const token = await impactToken(workspace, affected.value);
  if (args.ifAffected !== undefined && args.ifAffected !== token)
    return refuse(
      "precondition-failed",
      "This would retire other resources than the preview named",
    );
  const cascadeRequired = affected.value.length > 1;
  if (dryRun)
    return ok({
      ...(token === undefined ? {} : { affectedToken: token }),
      affected: affected.value.map(({ id }) => ({ id: id.id })),
      cascadeRequired,
      dryRun,
    });
  if (cascadeRequired && !cascade)
    return refuse(
      "referential-integrity",
      `Deleting ${current.id.id} also retires ${affected.value.length - 1} attached to it, which needs cascade`,
    );
  const tombstones = affected.value.map((prior) =>
    nextState(workspace, { id: prior.id.id, prior, state: "retired" }),
  );
  for (const tombstone of tombstones) {
    const kept = await workspace.stage(tombstone);
    if (!kept.ok) return kept;
  }
  return ok({
    affected: tombstones.map(({ id }) => toJson(id) ?? null),
    cascadeRequired,
    dryRun,
  });
}

// Names exactly the resources a delete would retire, each in the period of
// existence it is in now. A scope that cannot tell those apart has no token.
async function impactToken(
  workspace: Workspace,
  affected: ReadonlyArray<LiveResource>,
): Promise<string | undefined> {
  const members: [string, string][] = [];
  for (const { id } of affected) {
    const incarnation = await workspace.incarnation(id.id);
    if (incarnation === undefined) return undefined;
    members.push([id.id, incarnation]);
  }
  const [target] = members;
  const set = members.toSorted(([left], [right]) =>
    compareCodeUnits(left, right),
  );
  return createHash("sha256")
    .update(JSON.stringify([target, set]))
    .digest("base64url");
}
