import { type Fault, isLive, type Resource } from "../contracts.ts";
import type { UpdateArguments } from "../contracts/calls.ts";
import { compileFilter } from "../domain/predicate.ts";
import type { WriteGuards } from "../domain/resource-lifecycle.ts";
import { err, ok, type Result } from "../result.ts";
import type { RevisionModel, Workspace } from "./workspace.ts";

// A revision guard asks an unversioned scope for a comparison it cannot make.
export const refusedGuard = (
  revisionModel: RevisionModel,
  { ifRevision }: Readonly<{ ifRevision?: unknown }>,
): Fault | undefined =>
  revisionModel === "unversioned" && ifRevision !== undefined ?
    {
      code: "capability-not-supported",
      detail: "This scope keeps no revisions, so it offers no ifRevision guard",
    }
  : undefined;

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
  const refused = refusedGuard(workspace.model.revisionModel, args);
  if (refused !== undefined) return err(refused);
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
