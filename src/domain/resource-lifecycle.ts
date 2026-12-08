import type {
  Fault,
  JsonPatch,
  Resource,
  ResourceId,
  WritableResource,
} from "../contracts.ts";
import { assertNever, err, ok, type Result } from "../result.ts";
import type { DeleteMode, PutGuards, WriteGuards } from "../store.ts";
import {
  claimsCoreType,
  RESERVED_TYPE,
  resolveAuthority,
} from "./authority.ts";
import { isReservedId, RESERVED_IDENTITY } from "./resource-id.ts";
import { patchResource } from "./resource-patch.ts";
import { canonicalWritable, matchesFilter } from "./resource-value.ts";

export type ResourceCommand =
  | Readonly<{ kind: "create"; resource: WritableResource }>
  | Readonly<{ kind: "put"; resource: WritableResource; guards: PutGuards }>
  | Readonly<{ kind: "patch"; patch: JsonPatch; guards: WriteGuards }>
  | Readonly<{ kind: "delete"; guards: WriteGuards; mode: DeleteMode }>;

// A plan that keeps or retires the current resource carries it as the caller
// read it, so a store's stored type survives planning.
export type ResourcePlan<R extends Resource = Resource> =
  | Readonly<{ kind: "unchanged"; resource: R }>
  | Readonly<{ kind: "preview" }>
  | Readonly<{ kind: "write"; writable: WritableResource }>
  | Readonly<{ kind: "retire"; resource: R }>;

function refuse(code: Fault["code"]): Result<never, Fault> {
  return err({ code });
}

function propose<R extends Resource>(
  current: R | undefined,
  candidate: WritableResource,
): Result<ResourcePlan<R>, Fault> {
  const writable = resolveAuthority(candidate);
  if (claimsCoreType(writable))
    return err({ code: "invalid-parameter", detail: RESERVED_TYPE });
  if (
    current !== undefined &&
    canonicalWritable(current) === canonicalWritable(writable)
  ) {
    return ok({ kind: "unchanged", resource: current });
  }
  return ok({ kind: "write", writable });
}

type GuardedCommand = Exclude<ResourceCommand, { kind: "create" }>;

export function planResource<R extends Resource>(
  input: Readonly<{
    id: ResourceId;
    current: R | undefined;
    command: ResourceCommand;
  }>,
): Result<ResourcePlan<R>, Fault> {
  const { id, command, current } = input;
  if (isReservedId(id))
    return err({ code: "invalid-parameter", detail: RESERVED_IDENTITY });
  if (command.kind === "create") {
    return current === undefined ?
        propose<R>(undefined, command.resource)
      : refuse("identity-taken");
  }
  return current === undefined ?
      planAbsent<R>(command)
    : planPresent(current, command);
}

// Only a put claims an absent identity, and no guard holds of a missing representation.
function planAbsent<R extends Resource>(
  command: GuardedCommand,
): Result<ResourcePlan<R>, Fault> {
  if (command.kind !== "put") return refuse("resource-not-found");
  const { expect, precondition } = command.guards;
  if (expect?.kind === "revision") return refuse("revision-mismatch");
  if (precondition !== undefined) return refuse("precondition-failed");
  return propose<R>(undefined, command.resource);
}

function planPresent<R extends Resource>(
  current: R,
  command: GuardedCommand,
): Result<ResourcePlan<R>, Fault> {
  const { expect, precondition } = command.guards;
  if (expect?.kind === "absent") return refuse("identity-taken");
  if (current.retired === true && command.kind !== "delete")
    return refuse("resource-erased");
  if (expect?.kind === "revision" && expect.revision !== current.id.rev)
    return refuse("revision-mismatch");
  if (precondition !== undefined && !matchesFilter(current, precondition))
    return refuse("precondition-failed");
  switch (command.kind) {
    case "put":
      return propose(current, command.resource);
    case "patch": {
      const patched = patchResource({
        resource: current,
        patch: command.patch,
      });
      return patched.ok ? propose(current, patched.value) : patched;
    }
    case "delete":
      if (command.mode === "dry-run") return ok({ kind: "preview" });
      return ok(
        current.retired === true ?
          { kind: "unchanged", resource: current }
        : { kind: "retire", resource: current },
      );
    default:
      return assertNever(command);
  }
}
