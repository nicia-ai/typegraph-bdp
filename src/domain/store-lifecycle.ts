import { z } from "zod";

import { assertNever, err, ok, type Result } from "../result.ts";

// The lifecycle of one control-plane store in its Durable Object. The object
// delivers one event at a time: it starts and opens inside
// `blockConcurrencyWhile`, so no other event arrives while a store is starting
// or opening. `Handle` is the open scope's request handler, which the lifecycle
// carries but never inspects.

export const STORE_PHASES = [
  "starting",
  "absent",
  "opening",
  "open",
  "failed",
] as const;
type StorePhase = (typeof STORE_PHASES)[number];

// Who waits on an open: the object starting with a stored record, the creator
// of a new store, or a request to a store that failed to open.
const OPEN_TRIGGERS = ["start", "create", "request"] as const;
type OpenTrigger = (typeof OPEN_TRIGGERS)[number];

export const STORE_EVENTS = [
  "started",
  "create",
  "opened",
  "open-failed",
  "request",
  "destroy",
] as const;
export type StoreEventKind = (typeof STORE_EVENTS)[number];

export const STORE_REFUSALS = [
  "not-started",
  "already-started",
  "already-exists",
  "opening",
  "not-opening",
] as const;
export type StoreRefusalCode = (typeof STORE_REFUSALS)[number];

export const STORE_REPLIES = [
  "created",
  "deleted",
  "missing",
  "unavailable",
] as const;
export type StoreReply = (typeof STORE_REPLIES)[number];

export type StoreState<Handle> =
  | Readonly<{ phase: "starting" }>
  | Readonly<{ phase: "absent" }>
  | Readonly<{ phase: "opening"; trigger: OpenTrigger }>
  | Readonly<{ phase: "open"; handle: Handle }>
  | Readonly<{ phase: "failed" }>;

export function storeStateSchema<Handle>(
  handle: z.ZodType<Handle>,
): z.ZodType<StoreState<Handle>> {
  return z.discriminatedUnion("phase", [
    z.strictObject({ phase: z.literal("starting") }).readonly(),
    z.strictObject({ phase: z.literal("absent") }).readonly(),
    z
      .strictObject({
        phase: z.literal("opening"),
        trigger: z.enum(OPEN_TRIGGERS),
      })
      .readonly(),
    z.strictObject({ phase: z.literal("open"), handle }).readonly(),
    z.strictObject({ phase: z.literal("failed") }).readonly(),
  ]);
}

// `started` says whether the object found a store record when it started.
// Without one it holds no store, but it may hold the tables of a create that
// stopped before writing its record, so it erases them.
export type StoreEvent<Handle> =
  | Readonly<{ kind: "started"; record: "stored" | "none" }>
  | Readonly<{ kind: "create" }>
  | Readonly<{ kind: "opened"; handle: Handle }>
  | Readonly<{ kind: "open-failed" }>
  | Readonly<{ kind: "request" }>
  | Readonly<{ kind: "destroy" }>;

// The object carries out effects in order. `open-stored` opens the scope its
// stored record names; `open-new` opens the creator's scope and only then
// stores its record. Either answers with `opened` or `open-failed`, the next
// event. `erase` deletes every stored key and table. `serve` hands the request
// to the open scope, and `reply` answers the call that delivered the event.
// An open, `serve`, or `reply` is always the last effect.
export type StoreEffect<Handle> =
  | Readonly<{ kind: "open-stored" }>
  | Readonly<{ kind: "open-new" }>
  | Readonly<{ kind: "erase" }>
  | Readonly<{ kind: "serve"; handle: Handle }>
  | Readonly<{ kind: "reply"; reply: StoreReply }>;

type StoreTransition<Handle> = Readonly<{
  next: StoreState<Handle>;
  effects: ReadonlyArray<StoreEffect<Handle>>;
}>;

// An event the phase never receives from a well-behaved object.
type StoreRefusal = Readonly<{
  code: StoreRefusalCode;
  phase: StorePhase;
  event: StoreEventKind;
}>;

export type StoreStep<Handle> = Result<StoreTransition<Handle>, StoreRefusal>;

const reply = (answer: StoreReply) =>
  ({ kind: "reply", reply: answer }) as const;

function to<Handle>(
  next: StoreState<Handle>,
  ...effects: ReadonlyArray<StoreEffect<Handle>>
): StoreStep<Handle> {
  return ok({ next, effects });
}

function opened<Handle>(
  trigger: OpenTrigger,
  handle: Handle,
): StoreStep<Handle> {
  const open = { phase: "open", handle } as const;
  switch (trigger) {
    case "start":
      return to(open);
    case "create":
      return to(open, reply("created"));
    case "request":
      return to(open, { kind: "serve", handle });
    default:
      return assertNever(trigger);
  }
}

// A failed create leaves nothing behind, so its creator can simply retry. A
// stored record that cannot open is kept, and each request retries it.
function openFailed<Handle>(trigger: OpenTrigger): StoreStep<Handle> {
  switch (trigger) {
    case "start":
      return to({ phase: "failed" });
    case "create":
      return to({ phase: "absent" }, { kind: "erase" }, reply("unavailable"));
    case "request":
      return to({ phase: "failed" }, reply("unavailable"));
    default:
      return assertNever(trigger);
  }
}

export function transitionStore<Handle>(
  state: StoreState<Handle>,
  event: StoreEvent<Handle>,
): StoreStep<Handle> {
  const refuse = (code: StoreRefusalCode): StoreStep<Handle> =>
    err({ code, phase: state.phase, event: event.kind });

  if (event.kind === "started") {
    if (state.phase !== "starting") return refuse("already-started");
    return event.record === "none" ?
        to({ phase: "absent" }, { kind: "erase" })
      : to({ phase: "opening", trigger: "start" }, { kind: "open-stored" });
  }
  if (event.kind === "opened" || event.kind === "open-failed") {
    if (state.phase !== "opening") return refuse("not-opening");
    return event.kind === "opened" ?
        opened(state.trigger, event.handle)
      : openFailed(state.trigger);
  }
  if (state.phase === "starting") return refuse("not-started");
  if (state.phase === "opening") return refuse("opening");

  switch (event.kind) {
    // IDs are freshly minted, so a failed object met by a create has lost its
    // presence read: the create is declined for a retry.
    case "create":
      switch (state.phase) {
        case "absent":
          return to(
            { phase: "opening", trigger: "create" },
            { kind: "open-new" },
          );
        case "failed":
          return to(state, reply("unavailable"));
        case "open":
          return refuse("already-exists");
        default:
          return assertNever(state);
      }
    case "request":
      switch (state.phase) {
        case "absent":
          return to(state, reply("missing"));
        case "open":
          return to(state, { kind: "serve", handle: state.handle });
        case "failed":
          return to(
            { phase: "opening", trigger: "request" },
            { kind: "open-stored" },
          );
        default:
          return assertNever(state);
      }
    case "destroy":
      return state.phase === "absent" ?
          to(state, reply("missing"))
        : to({ phase: "absent" }, { kind: "erase" }, reply("deleted"));
    default:
      return assertNever(event);
  }
}
