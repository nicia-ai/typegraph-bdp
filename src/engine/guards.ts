import { type Fault, isLive, type Resource } from "../contracts.ts";
import type { UpdateArguments } from "../contracts/calls.ts";
import { compileFilter } from "../domain/predicate.ts";
import type { WriteGuards } from "../domain/resource-lifecycle.ts";
import { err, ok, type Result } from "../result.ts";
import type { Workspace } from "./workspace.ts";

// A guard tests the resource as a read in this transaction would show it.
export async function compileGuards(
  workspace: Workspace,
  input: Readonly<{
    args: Pick<UpdateArguments, "ifRevision" | "precondition">;
    current: Resource | undefined;
  }>,
): Promise<Result<WriteGuards, Fault>> {
  const { args, current } = input;
  const { ifRevision, precondition } = args;
  if (precondition === undefined) return ok({ ifRevision });
  const test = compileFilter(workspace.catalog, precondition);
  if (!test.ok)
    return err({
      code: "invalid-parameter",
      detail: test.error.detail ?? "Invalid precondition",
    });
  if (current === undefined || !isLive(current))
    return ok({ ifRevision, precondition: () => false });
  const shown = await workspace.present(current);
  if (!shown.ok) return shown;
  const holds = test.value(shown.value);
  return ok({ ifRevision, precondition: () => holds });
}
