import { randomUUID } from "node:crypto";

import { asNodeId, type Store } from "@nicia-ai/typegraph";

import {
  type Fault,
  type IdempotencyKey,
  LIMITS,
  type RequestedId,
  type Resource,
  type ResourceId,
  resourceIdSchema,
  type Revision,
} from "../contracts.ts";
import { isReservedId } from "../domain/resource-id.ts";
import {
  planResource,
  type ResourceCommand,
  type ResourcePlan,
} from "../domain/resource-lifecycle.ts";
import { AppError } from "../errors.ts";
import {
  type graph,
  type GraphTransaction,
  type Revision as RevisionNode,
} from "../graph.ts";
import { NESTING_DEPTH_ERROR, nestsTooDeep } from "../parsing.ts";
import { assertNever, err, mapResult, ok, type Result } from "../result.ts";
import type {
  BdpStore,
  DeleteOutcome,
  WriteContext,
  WriteOutcome,
  WrittenRef,
} from "../store.ts";
import {
  activateIntrinsics,
  intrinsicAt,
  pinnedIntrinsic,
} from "./typegraph/intrinsics.ts";
import {
  changesPage,
  enumeratePage,
  revisionsPage,
} from "./typegraph/pages.ts";
import {
  currentAt,
  revisionOf,
  revisionRepresentation,
  type StoredRevision,
} from "./typegraph/revision.ts";
import {
  advanceScope,
  openScopeState,
  registerIdentity,
  registerType,
  scopeState,
} from "./typegraph/scope.ts";

// A versioned BDP scope kept in the TypeGraph graph of src/graph.ts, on any engine.
//
// Every write is one `commit`: a read_write transaction that appends the
// resource's next revision at the scope's next ordinal and advances the scope
// state to it. The revision log is also the changefeed. Every read is one
// read_only transaction, so it sees one snapshot; a paged read signs the
// ordinals it read at into its cursor, so its continuations read at them too.

type TransactionMode = "read_only" | "read_write";

// What a storage engine contributes: how its TypeGraph store runs a transaction,
// how each call against it is retried and classified, and its lifecycle. A commit
// reads the scope ordinal and writes its successor, so a read_write transaction
// must exclude other writers and observe every earlier commit. A read_only
// transaction must read one snapshot.
type TypeGraphBackend = Readonly<{
  store: Pick<Store<typeof graph>, "materializeIndexes" | "close">;
  transaction: <T>(
    run: (tx: GraphTransaction) => Promise<T>,
    mode: TransactionMode,
  ) => Promise<T>;
  call: <T>(what: string, run: () => Promise<T>) => Promise<T>;
  // What the engine holds beside the store, such as a pool or a lock, released after it closes.
  release?: () => Promise<void>;
}>;

// For engines that already admit one writer at a time and read from snapshots.
export function singleWriterTransactions(
  store: Store<typeof graph>,
): TypeGraphBackend["transaction"] {
  return (run, mode) => store.transaction(run, { accessMode: mode });
}

export type TypeGraphStoreOptions = Readonly<{
  backend: TypeGraphBackend;
  // The time a commit records; the system clock when absent.
  clock?: () => Date;
  // Runs inside each committing transaction after its writes. A throw rolls the commit back.
  beforeCommit?: () => void;
}>;

export type TypeGraphStore = BdpStore &
  Required<Pick<BdpStore, "configureIntrinsics">> &
  Readonly<{ close: () => Promise<void> }>;

// Takes ownership of the backend store and closes it with the returned store.
export async function createTypeGraphStore(
  options: TypeGraphStoreOptions,
): Promise<TypeGraphStore> {
  const { backend, clock = () => new Date(), beforeCommit } = options;
  const close = closeOnce(backend);
  const transaction: TypeGraphBackend["transaction"] = (run, mode) =>
    backend.call("transaction", () => backend.transaction(run, mode));
  try {
    await materializeIndexes(backend);
    await transaction(openScopeState, "read_write");
  } catch (cause) {
    await close();
    throw cause;
  }

  const commitCommand = (input: Write): Promise<Result<DeleteOutcome, Fault>> =>
    transaction(
      (tx) => commit(tx, { ...input, clock, beforeCommit }),
      "read_write",
    );
  const commitWrite = async (
    input: Write,
  ): Promise<Result<WriteOutcome, Fault>> =>
    mapResult(await commitCommand(input), writeOutcome);
  const read = <T>(run: (tx: GraphTransaction) => Promise<T>): Promise<T> =>
    transaction(run, "read_only");

  return {
    create: async ({ context, requestedId, resource }) => {
      const id = allocateId(requestedId);
      if (!id.ok) return id;
      const { idempotencyKey, ...rest } = context;
      return commitWrite({
        id: id.value,
        command: { kind: "create", resource },
        context: rest,
        replayKey: idempotencyKey,
      });
    },
    put: ({ id, resource, guards, context }) =>
      commitWrite({ id, command: { kind: "put", resource, guards }, context }),
    patch: ({ id, patch, guards, context }) =>
      commitWrite({ id, command: { kind: "patch", patch, guards }, context }),
    delete: ({ id, guards, context, mode = "commit" }) =>
      commitCommand({ id, command: { kind: "delete", guards, mode }, context }),
    get: (input) => read((tx) => readResource(tx, input)),
    enumerate: (input) => read((tx) => enumeratePage(tx, input)),
    revisions: (input) => read((tx) => revisionsPage(tx, input)),
    changes: (input) => read((tx) => changesPage(tx, input)),
    configureIntrinsics: (descriptors) =>
      transaction(
        (tx) => activateIntrinsics(tx, descriptors, beforeCommit),
        "read_write",
      ),
    close,
  };
}

type Write = Readonly<{
  id: ResourceId;
  command: ResourceCommand;
  context: WriteContext;
  // Only a create carries one.
  replayKey?: IdempotencyKey | undefined;
}>;

type CommitHooks = Readonly<{
  clock: () => Date;
  beforeCommit: (() => void) | undefined;
}>;

// One write, in its read_write transaction: a keyed create that already
// committed replays; any other write is planned against the current revision,
// and a plan that changes it appends a revision at the scope's next ordinal.
async function commit(
  tx: GraphTransaction,
  input: Write & CommitHooks,
): Promise<Result<DeleteOutcome, Fault>> {
  const { id, command, replayKey } = input;
  const replayed = await findReplay(tx, replayKey);
  if (replayed !== undefined) return ok({ kind: "unchanged", ref: replayed });
  const prior = await currentAt(tx, { id });
  const planned = planResource({ id, current: prior, command });
  if (!planned.ok) return planned;
  const plan = planned.value;
  switch (plan.kind) {
    case "unchanged":
      return ok({ kind: "unchanged", ref: writtenRef(plan.resource) });
    case "preview":
      return ok({ kind: "dry-run" });
    case "write":
    case "retire": {
      const ordinal = (await scopeState(tx)).ordinal + 1;
      const appended = await appendRevision(tx, {
        ...input,
        plan,
        prior,
        ordinal,
        at: input.clock().toISOString(),
      });
      if (!appended.ok) return appended;
      await advanceScope(tx, { ordinal });
      input.beforeCommit?.();
      return appended;
    }
    default:
      return assertNever(plan);
  }
}

// A create whose idempotency key already committed answers with that commit's revision.
async function findReplay(
  tx: GraphTransaction,
  replayKey: IdempotencyKey | undefined,
): Promise<WrittenRef | undefined> {
  if (replayKey === undefined) return undefined;
  const [node] = await tx.nodes.BdpRevision.find({
    where: (row) => row.replayKey.eq(replayKey),
    limit: 1,
  });
  return node === undefined ? undefined : writtenRef(revisionOf(node));
}

// Stores the planned state as the identity's revision at the ordinal, and
// indexes a new identity and each type it comes to hold.
async function appendRevision(
  tx: GraphTransaction,
  input: Omit<Write, "command"> &
    Readonly<{
      plan: Extract<ResourcePlan, { kind: "write" | "retire" }>;
      prior: StoredRevision | undefined;
      ordinal: number;
      at: string;
    }>,
): Promise<Result<Extract<WriteOutcome, { kind: "committed" }>, Fault>> {
  const { id, plan, prior, context, replayKey, ordinal, at } = input;
  const revision = randomUUID();
  const transaction = randomUUID();
  const representation = revisionRepresentation({
    plan,
    id,
    prior,
    context,
    at,
    revision,
  });
  // A patch can nest a value deeper than any request could, and a stored
  // representation must stay parseable.
  const serialized = JSON.stringify(representation);
  if (nestsTooDeep(serialized))
    return err({ code: "validation-failed", detail: NESTING_DEPTH_ERROR });
  if (prior === undefined)
    await registerIdentity(tx, { id, ordinal, source: "durable" });
  await tx.nodes.BdpRevision.create(
    {
      resourceId: id,
      ordinal,
      representation: serialized,
      transaction,
      ...(context.cause === undefined ? {} : { cause: context.cause }),
      ...(context.metadata === undefined ?
        {}
      : { requestMetadata: JSON.stringify(context.metadata) }),
      ...(replayKey === undefined ? {} : { replayKey }),
    },
    { id: revision },
  );
  await registerType(tx, { id, type: representation.type });
  return ok({ kind: "committed", ref: { id, rev: revision }, transaction });
}

function writtenRef({ id }: StoredRevision): WrittenRef {
  return { id: id.id, rev: id.rev };
}

// Only a dry-run delete previews, so every other command's outcome is a write's.
function writeOutcome(outcome: DeleteOutcome): WriteOutcome {
  if (outcome.kind === "dry-run")
    throw new AppError("internal", "A write was planned as a dry run");
  return outcome;
}

// The exact requested identity, or a fresh one beneath the requested prefix if any.
function allocateId(
  requested: RequestedId | undefined,
): Result<ResourceId, Fault> {
  if (requested?.kind === "exact") return ok(requested.value);
  const id = resourceIdSchema.safeParse(
    requested === undefined ? randomUUID() : (
      `${requested.value}/${randomUUID()}`
    ),
  );
  return id.success ?
      ok(id.data)
    : err({
        code: "invalid-parameter",
        detail: `The prefix leaves no room for an allocated id within ${String(LIMITS.idLength)} UTF-16 code units`,
      });
}

// A reserved id reads the scope's intrinsic when one is active or pinned; every
// other read is of the durable revision log.
async function readResource(
  tx: GraphTransaction,
  input: Readonly<{ id: ResourceId; revision?: Revision }>,
): Promise<Result<Resource, Fault>> {
  const { id, revision } = input;
  if (isReservedId(id)) {
    const intrinsic =
      revision === undefined ?
        await intrinsicAt(tx, {
          id,
          cut: (await scopeState(tx)).intrinsicOrdinal,
        })
      : await pinnedIntrinsic(tx, { id, revision });
    if (intrinsic !== undefined) return ok(intrinsic);
  }
  if (revision === undefined) {
    const current = await currentAt(tx, { id });
    return (
      current === undefined ? err({ code: "resource-not-found" })
      : current.retired === true ? err({ code: "resource-erased" })
      : ok(current)
    );
  }
  const node = await tx.nodes.BdpRevision.getById(
    asNodeId<typeof RevisionNode>(revision),
  );
  return node?.resourceId === id ?
      ok(revisionOf(node))
    : err({ code: "resource-not-found" });
}

async function materializeIndexes(backend: TypeGraphBackend): Promise<void> {
  await backend.call("indexes", async () => {
    const { results } = await backend.store.materializeIndexes({
      stopOnError: true,
    });
    for (const result of results) {
      if (result.status === "failed" || result.status === "skipped")
        throw (
          result.error ??
          new AppError(
            "internal",
            `Unable to materialize ${result.indexName}`,
            {
              cause: result,
            },
          )
        );
    }
  });
}

// Every close after the first settles with the first.
function closeOnce(backend: TypeGraphBackend): () => Promise<void> {
  let closed: Promise<void> | undefined;
  return () => {
    closed ??= backend.call("close", async () => {
      try {
        await backend.store.close();
      } finally {
        await backend.release?.();
      }
    });
    return closed;
  };
}
