import type {
  Fault,
  JsonPatch,
  Resource,
  ResourceId,
  WritableResource,
} from "../contracts.ts";
import { assertNever, err, ok, type Result } from "../result.ts";
import type { DeleteMode, PutGuards, WriteGuards } from "../store.ts";
import { resolveAuthority } from "./authority.ts";
import { isReservedId, RESERVED_IDENTITY } from "./resource-id.ts";
import { patchResource } from "./resource-patch.ts";
import { canonicalWritable, matchesFilter } from "./resource-value.ts";

export type ResourceCommand =
  | Readonly<{ kind: "create"; resource: WritableResource }>
  | Readonly<{ kind: "put"; resource: WritableResource; guards: PutGuards }>
  | Readonly<{ kind: "patch"; patch: JsonPatch; guards: WriteGuards }>
  | Readonly<{ kind: "delete"; guards: WriteGuards; mode: DeleteMode }>;

export type ResourcePlan =
  | Readonly<{ kind: "unchanged"; resource: Resource }>
  | Readonly<{ kind: "preview" }>
  | Readonly<{ kind: "write"; writable: WritableResource }>
  | Readonly<{ kind: "retire"; resource: Resource }>;

function refuse(code: Fault["code"]): Result<never, Fault> {
  return err({ code });
}

function propose(
  current: Resource | undefined,
  candidate: WritableResource,
): Result<ResourcePlan, Fault> {
  const writable = resolveAuthority(candidate);
  if (
    current !== undefined &&
    canonicalWritable(current) === canonicalWritable(writable)
  ) {
    return ok({ kind: "unchanged", resource: current });
  }
  return ok({ kind: "write", writable });
}

export function planResource(
  input: Readonly<{
    id: ResourceId;
    current: Resource | undefined;
    command: ResourceCommand;
  }>,
): Result<ResourcePlan, Fault> {
  const { id, command, current } = input;
  if (isReservedId(id))
    return err({ code: "invalid-parameter", detail: RESERVED_IDENTITY });
  if (command.kind === "create") {
    return current === undefined ?
        propose(current, command.resource)
      : refuse("identity-taken");
  }
  const { expect, precondition } = command.guards;
  if (expect?.kind === "absent" && current !== undefined)
    return refuse("identity-taken");
  if (current === undefined && command.kind !== "put")
    return refuse("resource-not-found");
  if (current?.retired === true && command.kind !== "delete")
    return refuse("resource-erased");
  if (expect?.kind === "revision" && expect.revision !== current?.id.rev)
    return refuse("revision-mismatch");
  if (
    precondition !== undefined &&
    (current === undefined || !matchesFilter(current, precondition))
  ) {
    return refuse("precondition-failed");
  }
  switch (command.kind) {
    case "put":
      return propose(current, command.resource);
    case "patch": {
      if (current === undefined) return refuse("resource-not-found");
      const patched = patchResource({
        resource: current,
        patch: command.patch,
      });
      return patched.ok ? propose(current, patched.value) : patched;
    }
    case "delete":
      if (current === undefined) return refuse("resource-not-found");
      if (command.mode === "dry-run") return ok({ kind: "preview" });
      return current.retired === true ?
          ok({ kind: "unchanged", resource: current })
        : ok({ kind: "retire", resource: current });
    default:
      return assertNever(command);
  }
}
