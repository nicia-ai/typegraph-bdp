import { z } from "zod";

import { assertNever } from "../result.ts";

const descriptorRevisionSchema = z.string().min(1);

export const intrinsicStateSchema = z.discriminatedUnion("phase", [
  z.strictObject({ phase: z.literal("absent") }).readonly(),
  z
    .strictObject({
      phase: z.literal("active"),
      descriptorRevision: descriptorRevisionSchema,
    })
    .readonly(),
  z.strictObject({ phase: z.literal("ended") }).readonly(),
]);
export type IntrinsicState = z.infer<typeof intrinsicStateSchema>;

// One scope configuration either declares the descriptor at a revision or omits it.
export type IntrinsicEvent =
  | Readonly<{ kind: "activate"; descriptorRevision: string }>
  | Readonly<{ kind: "withdraw" }>;

// The storage shell applies effects in order within one activation transaction.
// `verify` checks that a still-active revision stores the configured body.
// `register` claims the identity in the inventory on first activation.
// `end` closes the active revision, and `append` stores the configured one.
export type IntrinsicEffect =
  | Readonly<{ kind: "verify" }>
  | Readonly<{ kind: "register" }>
  | Readonly<{ kind: "end" }>
  | Readonly<{ kind: "append"; descriptorRevision: string }>;

export type IntrinsicTransition = Readonly<{
  next: IntrinsicState;
  effects: ReadonlyArray<IntrinsicEffect>;
}>;

// The latest stored revision at or before a cut decides the phase at that cut.
export function intrinsicStateAt(
  latest:
    | Readonly<{ descriptorRevision: string; endedAt?: number | undefined }>
    | undefined,
  cut: number,
): IntrinsicState {
  if (latest === undefined) return { phase: "absent" };
  if (latest.endedAt !== undefined && latest.endedAt <= cut)
    return { phase: "ended" };
  return { phase: "active", descriptorRevision: latest.descriptorRevision };
}

function unchanged(state: IntrinsicState): IntrinsicTransition {
  return { next: state, effects: [] };
}

export function transitionIntrinsic(
  state: IntrinsicState,
  event: IntrinsicEvent,
): IntrinsicTransition {
  if (event.kind === "withdraw") {
    return state.phase === "active" ?
        { next: { phase: "ended" }, effects: [{ kind: "end" }] }
      : unchanged(state);
  }
  const { descriptorRevision } = event;
  const next = { phase: "active", descriptorRevision } as const;
  const append = { kind: "append", descriptorRevision } as const;
  switch (state.phase) {
    case "absent":
      return { next, effects: [{ kind: "register" }, append] };
    case "ended":
      return { next, effects: [append] };
    case "active":
      return state.descriptorRevision === descriptorRevision ?
          { next: state, effects: [{ kind: "verify" }] }
        : { next, effects: [{ kind: "end" }, append] };
    default:
      return assertNever(state);
  }
}
