import type { Fault, LiveResource, Resource } from "../contracts.ts";
import { isLive } from "../contracts.ts";
import { assertNever, err, ok, type Result } from "../result.ts";

// What one Core write does to the identity it addresses, before its effects
// are computed. An identity is absent, live or retired. Only an upsert revives
// a retired one, and it can require the retirement it has seen. No other guard
// holds without a live resource.

export type WriteGuards = Readonly<{
  ifRevision?: string | undefined;
  // A compiled precondition over the resource as a read shows it.
  precondition?: ((resource: LiveResource) => boolean) | undefined;
}>;

export type ResourceCommand =
  | Readonly<{ kind: "create" }>
  | Readonly<{
      kind: "update";
      guards: WriteGuards;
      absent: "refuse" | "upsert" | "require";
    }>
  | Readonly<{ kind: "delete"; guards: WriteGuards }>;

export type ResourceTransition =
  | Readonly<{ kind: "create" }>
  | Readonly<{ kind: "revive"; retired: Resource }>
  | Readonly<{ kind: "update" | "retire"; current: LiveResource }>;

export const LIFECYCLE_REFUSALS = [
  "identity-taken",
  "resource-not-found",
  "resource-retired",
  "revision-mismatch",
  "precondition-failed",
] as const satisfies ReadonlyArray<Fault["code"]>;
type LifecycleRefusal = (typeof LIFECYCLE_REFUSALS)[number];

const refuse = (
  code: LifecycleRefusal,
): Result<never, Readonly<{ code: LifecycleRefusal }>> => err({ code });

export function planTransition(
  current: Resource | undefined,
  command: ResourceCommand,
): Result<ResourceTransition, Readonly<{ code: LifecycleRefusal }>> {
  switch (command.kind) {
    case "create":
      return current === undefined ?
          ok({ kind: "create" })
        : refuse("identity-taken");
    case "update":
    case "delete": {
      if (current !== undefined && isLive(current))
        return planLive(current, command);
      const { ifRevision, precondition } = command.guards;
      const upserts =
        command.kind === "update" &&
        command.absent !== "refuse" &&
        precondition === undefined;
      if (current === undefined)
        return upserts && ifRevision === undefined ?
            ok({ kind: "create" })
          : refuse("resource-not-found");
      if (!upserts) return refuse("resource-retired");
      return ifRevision === undefined || ifRevision === current.id.rev ?
          ok({ kind: "revive", retired: current })
        : refuse("revision-mismatch");
    }
    default:
      return assertNever(command);
  }
}

function planLive(
  current: LiveResource,
  command: Exclude<ResourceCommand, { kind: "create" }>,
): Result<ResourceTransition, Readonly<{ code: LifecycleRefusal }>> {
  if (command.kind === "update" && command.absent === "require")
    return refuse("precondition-failed");
  const { ifRevision, precondition } = command.guards;
  if (ifRevision !== undefined && ifRevision !== current.id.rev)
    return refuse("revision-mismatch");
  if (precondition !== undefined && !precondition(current))
    return refuse("precondition-failed");
  return ok({ kind: command.kind === "update" ? "update" : "retire", current });
}
