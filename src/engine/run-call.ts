import {
  type Fault,
  isLive,
  type LiveResource,
  type ResourceId,
  resourceIdSchema,
  type ResourceRef,
} from "../contracts.ts";
import {
  type CallRequest,
  type IdempotencyKey,
  type Outcome,
  type Reply,
} from "../contracts/calls.ts";
import type { TransferFormat } from "../contracts/model.ts";
import type { InstalledOperation } from "../domain/packages/operations.ts";
import { localTarget, occurrencesOf } from "../domain/references.ts";
import { isReservedId } from "../domain/resource-id.ts";
import { AppError, isUpstreamFault, UpstreamError } from "../errors.ts";
import { problemOf } from "../problems.ts";
import { assertNever, err, ok, type Result } from "../result.ts";
import type { CallEngine, CallResult } from "../store.ts";
import {
  type CallContract,
  contractOf,
  executeCall,
  fingerprintOf,
  prepareCall,
  type PreparedCall,
} from "./call.ts";
import type { Settlement } from "./implementation.ts";
import { type Installation, servedAt } from "./installation.ts";
import {
  openWorkspace,
  type ScopeModel,
  type ScopeReader,
  type StagedChange,
} from "./workspace.ts";

// A Call over any store that offers one transaction: its key is looked up, its
// arguments checked, its operation run over what the transaction reads and
// stages, and its effects and saved reply kept together or not at all.

type SavedCall = Readonly<{
  fingerprint: string;
  contract: CallContract;
  // A fault when the complete reply can no longer be read back.
  reply: () => Promise<Result<Reply, Fault>>;
}>;

// What each accepted key was bound to, and the one reply it earned.
export type ReplayLog = Readonly<{
  saved: (key: string) => Promise<SavedCall | undefined>;
  save: (
    input: Readonly<{
      key: IdempotencyKey;
      fingerprint: string;
      contract: CallContract;
      reply: Reply;
      now: number;
    }>,
  ) => Promise<void>;
}>;

// What ties an event to the Call behind it. A root invocation starts its own
// cause.
type Correlation = Readonly<{
  cause: string;
  callId: string;
  causedBy?: string | undefined;
}>;

// An unsafe Call that ran, for a scope that records its Calls.
export type SettledCall = Readonly<{
  operation: string;
  at: string;
  correlation: Correlation;
  outcome: Outcome;
  // The format negotiated for a success. Any other outcome is sent as JSON.
  outputFormat: TransferFormat;
  commit?: Readonly<{
    transaction: string;
    changes: ReadonlyArray<StagedChange>;
  }>;
}>;

// One transaction as a Call uses it.
export type CallTransaction = Readonly<{
  // The stored resources. The installed descriptors are added to them.
  reader: ScopeReader;
  model: ScopeModel;
  replays?: ReplayLog;
  // Whether an ID nothing is installed under was once an operation's.
  wasInstalled?: (id: ResourceId) => Promise<boolean>;
  // Refuses a Call that will write, if only its saved reply, where this scope
  // cannot take one now.
  admit?: () => Promise<Result<unknown, Fault>>;
  record?: (call: SettledCall) => Promise<void>;
}>;

export type CallHooks = Readonly<{
  clock: () => Date;
  mint: () => string;
  // Runs inside the transaction after its writes. A throw rolls it back.
  beforeCommit?: (() => void) | undefined;
}>;

export type TransactionMode = "read_only" | "read_write";

// What a transaction hands back. `undo` asks for everything it wrote to be
// taken back, which only a store that writes as it stages can need.
type Undoable = Readonly<{ undo: boolean }>;
export type Transact<Tx> = <T extends Undoable>(
  mode: TransactionMode,
  run: (tx: Tx) => Promise<T>,
) => Promise<T>;

export type CallScope = Readonly<{
  installation: Installation;
  hooks: CallHooks;
  transact: Transact<CallTransaction>;
}>;

type CallInput = Parameters<CallEngine["call"]>[0];
type Attempt = Undoable &
  Readonly<{
    result: Result<CallResult, Fault>;
    // The reply a key earned whose effects are to be undone.
    unsaved?: Parameters<ReplayLog["save"]>[0];
  }>;

// A Call that was dispatched and then lost its store. Nothing may be read into
// its reply beyond that: what it wrote may or may not have been kept.
export class InterruptedCallError extends UpstreamError {
  readonly reply: Reply;

  constructor(reply: Reply, cause: unknown) {
    super("Call", "its store failed after dispatch", { cause });
    this.name = "InterruptedCallError";
    this.reply = reply;
  }
}

const pending = <T>(value: T): Undoable & Readonly<{ value: T }> => ({
  undo: false,
  value,
});

export function callEngineOf(scope: CallScope): CallEngine {
  const { installation, transact } = scope;
  const read = async <T>(
    run: (tx: CallTransaction) => Promise<T>,
  ): Promise<T> =>
    (await transact("read_only", async (tx) => pending(await run(tx)))).value;
  return {
    contract: ({ operation, key }) =>
      read(async (tx) => {
        const known =
          key === undefined ? undefined : await tx.replays?.saved(key);
        if (known !== undefined) return ok(known.contract);
        const resolved = await resolveOperation(tx, installation, operation);
        return resolved.ok ? ok(contractOf(resolved.value)) : resolved;
      }),
    call: (input) => runCall(scope, input),
    ...(installation.idempotency ?
      { saved: (request) => read((tx) => savedReply(tx, request)) }
    : {}),
  };
}

// The operation a path names, or why it cannot be called.
async function resolveOperation(
  tx: CallTransaction,
  installation: Installation,
  id: ResourceId,
): Promise<Result<InstalledOperation, Fault>> {
  const operation = installation.catalog.operations.get(id);
  if (operation !== undefined)
    return operation.binding === "call" ?
        ok(operation)
      : err({
          code: "method-not-allowed",
          detail: `${id} is bound to its own route and cannot be called`,
        });
  return err(
    (await absence(tx, installation, id)) ?? {
      code: "method-not-allowed",
      detail: `${id} is not an operation`,
    },
  );
}

// Why an identity names nothing current, or nothing where it does.
async function absence(
  tx: CallTransaction,
  installation: Installation,
  id: ResourceId,
): Promise<Fault | undefined> {
  const head = await withDescriptors(tx.reader, installation).head(id);
  if (head !== undefined && isLive(head)) return undefined;
  return {
    code:
      head !== undefined || (await tx.wasInstalled?.(id)) === true ?
        "resource-erased"
      : "resource-not-found",
  };
}

// The reply an earlier Call earned, for a reader still paging through it.
async function savedReply(
  { replays }: CallTransaction,
  { key, fingerprint }: Readonly<{ key: string; fingerprint: string }>,
): Promise<Result<CallResult, Fault>> {
  const saved = await replays?.saved(key);
  if (saved?.fingerprint !== fingerprint)
    return err({ code: "cursor-expired" });
  const reply = await saved.reply();
  return reply.ok ?
      ok({ reply: reply.value, contract: saved.contract })
    : reply;
}

// Whether a Call can write anything: effects, a record or a saved reply.
const isReadOnly = (
  { catalog }: Installation,
  { operation, request }: CallInput,
): boolean =>
  request.idempotencyKey === undefined &&
  catalog.operations.get(operation)?.body.safe === true;

async function runCall(
  scope: CallScope,
  input: CallInput,
): Promise<Result<CallResult, Fault>> {
  const { hooks, transact } = scope;
  const installation = servedAt(scope.installation, input.home);
  const progress = { dispatched: false };
  try {
    const { result, unsaved } = await transact(
      isReadOnly(installation, input) ? "read_only" : "read_write",
      (tx) => {
        progress.dispatched = false;
        return attemptCall(tx, {
          ...input,
          installation,
          hooks,
          dispatching: () => {
            progress.dispatched = true;
          },
        });
      },
    );
    if (unsaved === undefined) return result;
    // The refused effects are gone, and the refusal is what the key earned. An
    // attempt that overlapped this one may have earned its reply first.
    return (
      await transact("read_write", async (tx) => {
        const known = await answerSaved(tx, { ...input, ...unsaved });
        if (known !== undefined) return pending(known);
        await tx.replays?.save(unsaved);
        return pending(result);
      })
    ).value;
  } catch (cause) {
    if (!progress.dispatched || !isUpstreamFault(cause)) throw cause;
    const callId = hooks.mint();
    throw new InterruptedCallError(
      {
        callId,
        cause: callId,
        outcome: {
          kind: "fault",
          problem: problemOf({ code: "upstream-failure" }),
        },
      },
      cause,
    );
  }
}

const UNOFFERED = err<Fault>({ code: "not-acceptable" });

// What a key already bound answers: its saved reply, or why this request
// cannot have it.
async function answerSaved(
  tx: CallTransaction,
  input: Pick<CallInput, "format"> &
    Readonly<{ key: string | undefined; fingerprint: string }>,
): Promise<Result<CallResult, Fault> | undefined> {
  const saved =
    input.key === undefined ? undefined : await tx.replays?.saved(input.key);
  if (saved === undefined) return undefined;
  if (!saved.contract.responseFormats.includes(input.format)) return UNOFFERED;
  if (saved.fingerprint !== input.fingerprint)
    return err({
      code: "invalid-parameter",
      detail: "The idempotency key is bound to a different request",
    });
  const reply = await saved.reply();
  return reply.ok ?
      ok({ reply: reply.value, contract: saved.contract })
    : reply;
}

// A synchronous parent shares its cause with the Call it makes, and nothing a
// caller can send here proves that one did.
const UNPROVEN_CALLER = err<Fault>({
  code: "invalid-parameter",
  detail: "calledBy cannot be verified here. Use causedBy for detached work",
});

// Refused rather than run without the protection the key asks for.
const UNKEPT_KEY = err<Fault>({
  code: "capability-not-supported",
  detail: "This scope saves no replies, so it honors no idempotency key",
});

async function attemptCall(
  tx: CallTransaction,
  input: CallInput &
    Readonly<{
      installation: Installation;
      hooks: CallHooks;
      dispatching: () => void;
    }>,
): Promise<Attempt> {
  const { installation, hooks, request, format } = input;
  const settled = (result: Result<CallResult, Fault>): Attempt => ({
    undo: false,
    result,
  });
  const fingerprint = fingerprintOf(input);
  const { idempotencyKey: key } = request;
  const known = await answerSaved(tx, { format, key, fingerprint });
  if (known !== undefined) return settled(known);
  const operation = await resolveOperation(tx, installation, input.operation);
  if (!operation.ok) return settled(operation);
  const contract = contractOf(operation.value);
  if (!contract.responseFormats.includes(format)) return settled(UNOFFERED);
  if (key !== undefined && tx.replays === undefined) return settled(UNKEPT_KEY);
  if (request.calledBy !== undefined) return settled(UNPROVEN_CALLER);
  const prepared = prepareCall({
    installation,
    operation: operation.value,
    arguments: request.arguments,
  });
  if (!prepared.ok) return settled(prepared);
  const { target } = prepared.value;
  const missing =
    target === undefined ? undefined : (
      await targetFault(tx, installation, target)
    );
  if (missing !== undefined) return settled(err(missing));
  if (!isReadOnly(installation, input)) {
    const admitted = await tx.admit?.();
    if (admitted?.ok === false) return settled(admitted);
  }
  input.dispatching();
  const reply = await dispatch(tx, {
    ...input,
    prepared: prepared.value,
  });
  const undo = tx.model.store !== undefined && reply.outcome.kind !== "success";
  const result = ok({ reply, contract });
  const saving =
    key === undefined ? undefined : (
      { key, fingerprint, contract, reply, now: hooks.clock().getTime() }
    );
  if (undo)
    return {
      undo,
      result,
      ...(saving === undefined ? {} : { unsaved: saving }),
    };
  if (saving !== undefined) await tx.replays?.save(saving);
  if (!isReadOnly(installation, input)) hooks.beforeCommit?.();
  return settled(result);
}

// Why a Call cannot find the one resource it reads, told as a direct read of it
// would tell it.
async function targetFault(
  tx: CallTransaction,
  installation: Installation,
  { id, rev }: ResourceRef,
): Promise<Fault | undefined> {
  if (rev === undefined)
    return absence(tx, installation, resourceIdSchema.parse(id));
  if (tx.model.revisionModel === "unversioned")
    return {
      code: "invalid-parameter",
      detail: "This scope keeps no revisions to read",
    };
  const reader = withDescriptors(tx.reader, installation);
  return (await reader.revision?.(id, rev)) === undefined ?
      { code: "resource-not-found" }
    : undefined;
}

async function dispatch(
  tx: CallTransaction,
  input: Readonly<{
    installation: Installation;
    hooks: CallHooks;
    request: CallRequest;
    prepared: PreparedCall;
    format: TransferFormat;
  }>,
): Promise<Reply> {
  const { installation, request, prepared, format, hooks } = input;
  const { clock, mint } = hooks;
  const { operation } = prepared;
  const at = clock().toISOString();
  const workspace = openWorkspace({
    catalog: installation.catalog,
    facts: { at, provenance: request.provenance, mint },
    model: tx.model,
    reader: withDescriptors(tx.reader, installation),
  });
  const settlement = await executeCall({ installation, workspace }, prepared);
  const callId = mint();
  const changes = settlement.kind === "success" ? workspace.staged() : [];
  const outcome = outcomeOf(settlement);
  if (operation.body.safe === true && changes.length > 0)
    throw new AppError(
      "internal",
      `${operation.id} is safe and staged a change`,
    );
  const transaction = changes.length === 0 ? undefined : mint();
  if (operation.body.safe !== true)
    await tx.record?.({
      operation: operation.id,
      at,
      correlation: {
        cause: callId,
        callId,
        ...(request.causedBy === undefined ?
          {}
        : { causedBy: request.causedBy }),
      },
      outcome,
      outputFormat: format,
      ...(transaction === undefined ?
        {}
      : { commit: { transaction, changes } }),
    });
  return {
    callId,
    cause: callId,
    outcome,
    ...(transaction === undefined ? {} : { transaction }),
  };
}

function outcomeOf(settlement: Settlement): Outcome {
  switch (settlement.kind) {
    case "success":
    case "failure":
    case "canceled":
      return settlement;
    case "fault":
      return { kind: "fault", problem: problemOf(settlement.fault) };
    default:
      return assertNever(settlement);
  }
}

// The stored resources with the installed descriptors beside them, which
// resources can refer to and which refer to one another.
export function withDescriptors(
  reader: ScopeReader,
  { catalog, descriptors }: Installation,
): ScopeReader {
  const ownersOf = (id: string): ReadonlyArray<string> =>
    descriptors
      .filter((owner) => refersTo(owner, id))
      .map((owner) => owner.id.id);
  const refersTo = (owner: LiveResource, id: string): boolean =>
    occurrencesOf(catalog, owner).some(
      ({ target }) => localTarget(target) === id,
    );
  return {
    ...reader,
    head: async (id) =>
      descriptors.find((item) => item.id.id === id) ?? (await reader.head(id)),
    revision: async (id, rev) =>
      descriptors.find((item) => item.id.id === id && item.id.rev === rev) ??
      (await reader.revision?.(id, rev)),
    referrers: async (id) => [
      ...(await reader.referrers(id)),
      ...(isReservedId(id) ? ownersOf(id) : []),
    ],
    live: async (types) => [...(await reader.live(types)), ...descriptors],
  };
}
