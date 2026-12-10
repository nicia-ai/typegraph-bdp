import { z } from "zod";

import { type Resource, resourceSchema } from "../contracts.ts";
import { AppError } from "../errors.ts";
import { assertNever, err, ok, type Result } from "../result.ts";
import { canonicalWritable } from "./resource-value.ts";

export const capabilitiesId = "sys/capabilities";
export const changesId = "sys/changes";

const intrinsicIds: ReadonlySet<string> = new Set([capabilitiesId, changesId]);

// An intrinsic is computed by the service. Its rev validates the current
// representation; it names no revision a client can pin or page through.
export const isIntrinsicId = (id: string): boolean => intrinsicIds.has(id);

// A configured or stored intrinsic revision: local, versioned, and live.
export type VersionedIntrinsic<Id extends string = string> = Resource &
  Readonly<{
    id: Readonly<{ id: Id; rev: string; scope?: undefined }>;
    storageClass: "intrinsic";
    retired?: false;
  }>;

export function isVersionedIntrinsic(
  resource: Resource,
): resource is VersionedIntrinsic {
  return (
    resource.id.rev !== undefined &&
    resource.id.scope === undefined &&
    resource.storageClass === "intrinsic" &&
    resource.retired !== true
  );
}

function descriptorSchema<Id extends string>(id: Id) {
  return resourceSchema.refine(
    (resource): resource is VersionedIntrinsic<Id> =>
      isVersionedIntrinsic(resource) && resource.id.id === id,
    `Expected a local versioned intrinsic ${id}`,
  );
}

// The descriptors one scope configuration publishes. Every scope describes its
// capabilities; only a scope with a changefeed describes its channel.
const intrinsicDescriptorsSchema = z
  .strictObject({
    capabilities: descriptorSchema(capabilitiesId),
    changes: descriptorSchema(changesId).optional(),
  })
  .readonly();
export type IntrinsicDescriptors = z.infer<typeof intrinsicDescriptorsSchema>;

// The server derives its descriptors, so one that does not parse is its own fault.
export function intrinsicDescriptors(input: unknown): IntrinsicDescriptors {
  const parsed = intrinsicDescriptorsSchema.safeParse(input);
  if (!parsed.success)
    throw new AppError("internal", "Invalid intrinsic descriptors", {
      cause: parsed.error,
    });
  return parsed.data;
}

export function configuredIntrinsics(
  descriptors: IntrinsicDescriptors,
): ReadonlyArray<VersionedIntrinsic> {
  const { capabilities, changes } = descriptors;
  return changes === undefined ? [capabilities] : [capabilities, changes];
}

export const intrinsicStateSchema = z.discriminatedUnion("phase", [
  z.strictObject({ phase: z.literal("absent") }).readonly(),
  z
    .strictObject({
      phase: z.literal("active"),
      descriptorRevision: z.string().min(1),
      resource: resourceSchema.refine(isVersionedIntrinsic),
    })
    .readonly(),
  z.strictObject({ phase: z.literal("ended") }).readonly(),
]);
export type IntrinsicState = z.infer<typeof intrinsicStateSchema>;

// One scope configuration either declares the descriptor or omits it.
export type IntrinsicEvent =
  | Readonly<{
      kind: "activate";
      descriptor: VersionedIntrinsic;
      // The revision stored earlier under the descriptor's own revision token.
      earlier: VersionedIntrinsic | undefined;
      // The token that re-stores a descriptor whose revision `earlier` holds.
      freshRevision: string;
    }>
  | Readonly<{ kind: "withdraw" }>;

// The storage shell applies effects in order within one activation transaction.
// `register` claims the identity in the inventory on first activation.
// `end` closes the stored revision, and `append` stores the given one.
export type IntrinsicEffect =
  | Readonly<{ kind: "register" }>
  | Readonly<{ kind: "end"; revision: string }>
  | Readonly<{
      kind: "append";
      descriptorRevision: string;
      resource: VersionedIntrinsic;
    }>;

export const INTRINSIC_REFUSALS = ["revision-conflict"] as const;
export type IntrinsicRefusal = Readonly<{
  code: (typeof INTRINSIC_REFUSALS)[number];
}>;

export type IntrinsicTransition = Readonly<{
  next: IntrinsicState;
  effects: ReadonlyArray<IntrinsicEffect>;
}>;

// The latest stored revision at or before a cut decides the phase at that cut.
export function intrinsicStateAt(
  latest:
    | Readonly<{
        descriptorRevision: string;
        endedAt?: number | undefined;
        resource: VersionedIntrinsic;
      }>
    | undefined,
  cut: number,
): IntrinsicState {
  if (latest === undefined) return { phase: "absent" };
  if (latest.endedAt !== undefined && latest.endedAt <= cut)
    return { phase: "ended" };
  const { descriptorRevision, resource } = latest;
  return { phase: "active", descriptorRevision, resource };
}

// A descriptor revision identifies one representation for good.
function holds(stored: VersionedIntrinsic, descriptor: VersionedIntrinsic) {
  return canonicalWritable(stored) === canonicalWritable(descriptor);
}

export function transitionIntrinsic(
  state: IntrinsicState,
  event: IntrinsicEvent,
): Result<IntrinsicTransition, IntrinsicRefusal> {
  if (event.kind === "withdraw") {
    return ok(
      state.phase === "active" ?
        {
          next: { phase: "ended" },
          effects: [{ kind: "end", revision: state.resource.id.rev }],
        }
      : { next: state, effects: [] },
    );
  }
  const { descriptor, earlier, freshRevision } = event;
  const descriptorRevision = descriptor.id.rev;
  const conflict = err({ code: "revision-conflict" } as const);
  if (
    state.phase === "active" &&
    state.descriptorRevision === descriptorRevision
  ) {
    return holds(state.resource, descriptor) ?
        ok({ next: state, effects: [] })
      : conflict;
  }
  if (earlier !== undefined && !holds(earlier, descriptor)) return conflict;
  // A reactivated descriptor keeps its earlier pinned revision intact.
  const rev = earlier === undefined ? descriptorRevision : freshRevision;
  const resource = { ...descriptor, id: { id: descriptor.id.id, rev } };
  const append = { kind: "append", descriptorRevision, resource } as const;
  const next = { phase: "active", descriptorRevision, resource } as const;
  switch (state.phase) {
    case "absent":
      return ok({ next, effects: [{ kind: "register" }, append] });
    case "ended":
      return ok({ next, effects: [append] });
    case "active":
      return ok({
        next,
        effects: [{ kind: "end", revision: state.resource.id.rev }, append],
      });
    default:
      return assertNever(state);
  }
}
