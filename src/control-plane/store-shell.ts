import {
  type StoreEffect,
  type StoreEvent,
  type StoreReply,
  type StoreState,
  transitionStore,
} from "../domain/store-lifecycle.ts";
import { AppError, type FaultReporter } from "../errors.ts";
import { assertNever } from "../result.ts";

// The imperative shell of the store lifecycle: it delivers each event to the
// pure transition and carries out the returned effects in order over the
// object's storage. specs/StoreLifecycle.tla models it one storage call at a
// time. The caller delivers one call at a time, except that an open store may
// serve requests concurrently.

// An open store's request handler.
type StoreHandler<Req, Res> = (request: Req) => Promise<Res>;

// The object's own storage, as the lifecycle uses it. `readRecord` throws when
// the record is missing or cannot be read, and `openScope` may write the
// store's tables and still throw.
export type StoreStorage<StoreRecord, Req, Res> = Readonly<{
  hasRecord: () => Promise<boolean>;
  readRecord: () => Promise<StoreRecord>;
  openScope: (record: StoreRecord) => Promise<StoreHandler<Req, Res>>;
  writeRecord: (record: StoreRecord) => Promise<void>;
  deleteAll: () => Promise<void>;
}>;

export type StoreCreation = Extract<StoreReply, "created" | "unavailable">;
export type StoreDeletion = Extract<StoreReply, "deleted" | "missing">;
type StoreAnswer<Res> =
  | Readonly<{
      kind: "reply";
      reply: Extract<StoreReply, "missing" | "unavailable">;
    }>
  | Readonly<{ kind: "served"; response: Res }>;

export type StoreShell<StoreRecord, Req, Res> = Readonly<{
  state: () => StoreState<StoreHandler<Req, Res>>;
  start: (cause: string) => Promise<void>;
  create: (record: StoreRecord, cause: string) => Promise<StoreCreation>;
  destroy: (cause: string) => Promise<StoreDeletion>;
  request: (request: Req, cause: string) => Promise<StoreAnswer<Res>>;
}>;

// What the call that delivered an event brings to its effects.
type Call<StoreRecord, Req> =
  | Readonly<{ kind: "start" | "destroy"; cause: string }>
  | Readonly<{ kind: "create"; cause: string; record: StoreRecord }>
  | Readonly<{ kind: "request"; cause: string; request: Req }>;

type Outcome<Res> =
  | Readonly<{ kind: "reply"; reply: StoreReply }>
  | Readonly<{ kind: "served"; response: Res }>;

function expectReply<R extends StoreReply, Res>(
  outcome: Outcome<Res> | undefined,
  replies: ReadonlyArray<R>,
): R {
  const reply = replies.find(
    (candidate) => outcome?.kind === "reply" && outcome.reply === candidate,
  );
  if (reply === undefined)
    throw new AppError(
      "internal",
      `Store call ended with ${JSON.stringify(outcome)}`,
    );
  return reply;
}

function misplaced(effect: string, call: Readonly<{ kind: string }>): never {
  throw new AppError("internal", `A ${call.kind} call asked to ${effect}`);
}

export function createStoreShell<StoreRecord, Req, Res>(
  options: Readonly<{
    storage: StoreStorage<StoreRecord, Req, Res>;
    report: FaultReporter;
  }>,
): StoreShell<StoreRecord, Req, Res> {
  type Handle = StoreHandler<Req, Res>;
  const { storage, report } = options;
  let state: StoreState<Handle> = { phase: "starting" };

  // Applies one event and carries out its effects in order. An open's outcome
  // is the next event; a serve or reply is the call's outcome.
  async function run(
    event: StoreEvent<Handle>,
    call: Call<StoreRecord, Req>,
  ): Promise<Outcome<Res> | undefined> {
    const step = transitionStore(state, event);
    if (!step.ok)
      throw new AppError(
        "internal",
        `Store lifecycle refused ${step.error.event} while ${step.error.phase}: ${step.error.code}`,
      );
    state = step.value.next;
    for (const effect of step.value.effects) {
      const outcome = await carryOut(effect, call);
      if (outcome !== undefined) return outcome;
    }
    return undefined;
  }

  async function carryOut(
    effect: StoreEffect<Handle>,
    call: Call<StoreRecord, Req>,
  ): Promise<Outcome<Res> | undefined> {
    switch (effect.kind) {
      case "open-stored":
        return run(
          await opening(call, async () =>
            storage.openScope(await storage.readRecord()),
          ),
          call,
        );
      case "open-new": {
        if (call.kind !== "create") return misplaced("open a new store", call);
        const { record } = call;
        return run(
          await opening(call, async () => {
            const handle = await storage.openScope(record);
            await storage.writeRecord(record);
            return handle;
          }),
          call,
        );
      }
      case "erase":
        await storage.deleteAll();
        return undefined;
      case "serve":
        if (call.kind !== "request") return misplaced("serve", call);
        return { kind: "served", response: await effect.handle(call.request) };
      case "reply":
        return { kind: "reply", reply: effect.reply };
      default:
        return assertNever(effect);
    }
  }

  // An open that throws is reported and answered as `open-failed`, so nothing
  // escapes to reset the object.
  async function opening(
    call: Call<StoreRecord, Req>,
    open: () => Promise<Handle>,
  ): Promise<StoreEvent<Handle>> {
    try {
      return { kind: "opened", handle: await open() };
    } catch (error) {
      report({ error, cause: call.cause });
      return { kind: "open-failed" };
    }
  }

  // A record that cannot even be read may still exist, so opening it decides.
  async function recordPresence(cause: string): Promise<"stored" | "none"> {
    try {
      return (await storage.hasRecord()) ? "stored" : "none";
    } catch (error) {
      report({ error, cause });
      return "stored";
    }
  }

  return {
    state: () => state,
    async start(cause) {
      const outcome = await run(
        { kind: "started", record: await recordPresence(cause) },
        { kind: "start", cause },
      );
      if (outcome !== undefined)
        throw new AppError(
          "internal",
          `Store start ended with ${JSON.stringify(outcome)}`,
        );
    },
    async create(record, cause) {
      const outcome = await run(
        { kind: "create" },
        { kind: "create", cause, record },
      );
      return expectReply(outcome, ["created", "unavailable"]);
    },
    async destroy(cause) {
      const outcome = await run(
        { kind: "destroy" },
        { kind: "destroy", cause },
      );
      return expectReply(outcome, ["deleted", "missing"]);
    },
    async request(request, cause) {
      const outcome = await run(
        { kind: "request" },
        { kind: "request", cause, request },
      );
      if (outcome?.kind === "served") return outcome;
      return {
        kind: "reply",
        reply: expectReply(outcome, ["missing", "unavailable"]),
      };
    },
  };
}
