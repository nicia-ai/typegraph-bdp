import { type Fault, isLive, type ResourceId } from "../../contracts.ts";
import type { Outcome, Reply } from "../../contracts/calls.ts";
import type { TransferFormat } from "../../contracts/model.ts";
import type { InstalledOperation } from "../../domain/packages/operations.ts";
import {
  type CallContract,
  contractOf,
  executeCall,
  fingerprintOf,
  prepareCall,
  type PreparedCall,
} from "../../engine/call.ts";
import type { Settlement } from "../../engine/implementation.ts";
import type { Installation } from "../../engine/installation.ts";
import { openWorkspace } from "../../engine/workspace.ts";
import { AppError } from "../../errors.ts";
import type { GraphTransaction } from "../../graph.ts";
import { problemOf } from "../../problems.ts";
import { assertNever, err, ok, type Result } from "../../result.ts";
import type { CallEngine, CallResult } from "../../store.ts";
import {
  appendCommits,
  appendFrame,
  type Correlation,
  everyLive,
  originsOf,
  readHead,
  referrersOf,
} from "./log.ts";
import { saveCall, savedCall } from "./replay.ts";
import {
  advanceScope,
  archivedRevisions,
  checkCatalog,
  scopeState,
} from "./state.ts";

// A Call is one transaction: its key is looked up, its arguments checked, its
// operation run over staged state, and its events, effects and replay record
// written together.

export type CallHooks = Readonly<{
  clock: () => Date;
  mint: () => string;
  // Runs inside the transaction after its writes. A throw rolls it back.
  beforeCommit: (() => void) | undefined;
}>;

export type CallInput = Parameters<CallEngine["call"]>[0];

// The operation a path names, or why it cannot be called.
async function resolveOperation(
  tx: GraphTransaction,
  installation: Installation,
  id: ResourceId,
): Promise<Result<InstalledOperation, Fault>> {
  const operation = installation.catalog.operations.get(id);
  if (operation !== undefined)
    return operation.binding === "call" ?
        ok(operation)
      : err({
          code: "capability-not-supported",
          detail: `${id} is bound to its own route and cannot be called`,
        });
  const head = await readHead(tx, id);
  const removed =
    head === undefined ?
      (await archivedRevisions(tx, id)).length > 0 &&
      !installation.catalog.descriptors.some((item) => item.id.id === id)
    : !isLive(head);
  return err({ code: removed ? "resource-erased" : "resource-not-found" });
}

export async function callContract(
  tx: GraphTransaction,
  input: Readonly<{
    installation: Installation;
    operation: ResourceId;
    key: string | undefined;
  }>,
): Promise<Result<CallContract, Fault>> {
  const { installation, operation, key } = input;
  const saved = key === undefined ? undefined : await savedCall(tx, key);
  if (saved !== undefined) return ok(saved.contract);
  const resolved = await resolveOperation(tx, installation, operation);
  return resolved.ok ? ok(contractOf(resolved.value)) : resolved;
}

// The reply an earlier Call earned, for a reader still paging through it.
export async function savedReply(
  tx: GraphTransaction,
  { key, fingerprint }: Parameters<CallEngine["saved"]>[0],
): Promise<Result<Omit<CallResult, "format">, Fault>> {
  const saved = await savedCall(tx, key);
  if (saved?.fingerprint !== fingerprint)
    return err({ code: "cursor-expired" });
  const reply = await saved.reply();
  return reply.ok ?
      ok({ reply: reply.value, contract: saved.contract })
    : reply;
}

// Whether a Call can write anything: effects, frames or a replay record.
export const isReadOnly = (
  { catalog }: Installation,
  { operation, request }: CallInput,
): boolean =>
  request.idempotencyKey === undefined &&
  catalog.operations.get(operation)?.body.safe === true;

export async function runCall(
  tx: GraphTransaction,
  input: CallInput & CallHooks & Readonly<{ installation: Installation }>,
): Promise<Result<CallResult, Fault>> {
  const { installation, request, negotiate } = input;
  const fingerprint = fingerprintOf(input);
  const { idempotencyKey: key } = request;
  const saved = key === undefined ? undefined : await savedCall(tx, key);
  if (saved !== undefined) {
    const format = negotiate(saved.contract.responseFormats);
    if (!format.ok) return format;
    if (saved.fingerprint !== fingerprint)
      return err({
        code: "invalid-parameter",
        detail: "The idempotency key is bound to a different request",
      });
    const reply = await saved.reply();
    return reply.ok ?
        ok({
          reply: reply.value,
          contract: saved.contract,
          format: format.value,
        })
      : reply;
  }
  const operation = await resolveOperation(tx, installation, input.operation);
  if (!operation.ok) return operation;
  const contract = contractOf(operation.value);
  const format = negotiate(contract.responseFormats);
  if (!format.ok) return format;
  const prepared = prepareCall({
    installation,
    operation: operation.value,
    arguments: request.arguments,
  });
  if (!prepared.ok) return prepared;
  const reply = await dispatch(tx, {
    ...input,
    prepared: prepared.value,
    format: format.value,
  });
  if (!reply.ok) return reply;
  if (key !== undefined)
    await saveCall(tx, {
      key,
      fingerprint,
      contract,
      reply: reply.value,
      now: input.clock().getTime(),
    });
  if (!isReadOnly(installation, input)) input.beforeCommit?.();
  return ok({ reply: reply.value, contract, format: format.value });
}

async function dispatch(
  tx: GraphTransaction,
  input: CallInput &
    CallHooks &
    Readonly<{
      installation: Installation;
      prepared: PreparedCall;
      format: TransferFormat;
    }>,
): Promise<Result<Reply, Fault>> {
  const { installation, request, prepared, format, clock, mint } = input;
  const safe = prepared.operation.body.safe === true;
  const state = await scopeState(tx);
  if (!safe) {
    const current = checkCatalog(state, installation);
    if (!current.ok) return current;
  }
  const at = clock().toISOString();
  const { catalog } = installation;
  const workspace = openWorkspace({
    catalog,
    facts: { at, provenance: request.provenance, mint },
    reader: {
      head: async (id) =>
        catalog.descriptors.find((item) => item.id.id === id) ??
        (await readHead(tx, id)),
      referrers: (id) => referrersOf(tx, id),
      origins: () => originsOf(tx),
      live: async () => [...(await everyLive(tx)), ...catalog.descriptors],
    },
  });
  const settlement = await executeCall({ installation, workspace }, prepared);
  const callId = mint();
  // A root invocation starts its own cause.
  const correlation: Correlation = {
    cause: callId,
    callId,
    ...(request.causedBy === undefined ? {} : { causedBy: request.causedBy }),
    ...(request.calledBy === undefined ? {} : { calledBy: request.calledBy }),
  };
  const changes = settlement.kind === "success" ? workspace.staged() : [];
  const reply = (transaction?: string): Reply => ({
    callId,
    cause: callId,
    outcome: outcomeOf(settlement),
    ...(transaction === undefined ? {} : { transaction }),
  });
  if (safe) {
    if (changes.length > 0)
      throw new AppError(
        "internal",
        `${prepared.operation.id} is safe and staged a change`,
      );
    return ok(reply());
  }
  const entered = state.ordinal + 1;
  await appendFrame(tx, {
    ordinal: entered,
    at,
    ...correlation,
    kind: "call-enter",
    operation: { id: prepared.operation.id },
  });
  const transaction = changes.length === 0 ? undefined : mint();
  const last = await appendCommits(tx, {
    catalog,
    commits: transaction === undefined ? [] : [{ transaction, changes }],
    from: entered,
    at,
    correlation,
  });
  await appendFrame(tx, {
    ordinal: last + 1,
    at,
    ...correlation,
    kind: "call-leave",
    ...leaveOf(settlement, format),
  });
  await advanceScope(tx, last + 1);
  return ok(reply(transaction));
}

// How a frame records a settlement. A streamed success leaves its items out.
const leaveOf = (
  settlement: Settlement,
  format: TransferFormat,
): Readonly<{ outcome: Outcome; streamed?: true }> =>
  settlement.kind === "success" && (format === "jsonl" || format === "sse") ?
    { streamed: true, outcome: { kind: "success", value: null } }
  : { outcome: outcomeOf(settlement) };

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
