import { randomUUID } from "node:crypto";

import { asNodeId, type Store } from "@nicia-ai/typegraph";

import {
  type Fault,
  type Resource,
  type ResourceId,
  resourceIdSchema,
} from "../contracts.ts";
import { isReservedId } from "../domain/resource-id.ts";
import {
  planResource,
  type ResourceCommand,
} from "../domain/resource-lifecycle.ts";
import { AppError } from "../errors.ts";
import {
  type graph,
  type GraphTransaction,
  type Revision,
  stateId,
} from "../graph.ts";
import { err, mapResult, ok, requireDefined, type Result } from "../result.ts";
import type { BdpStore, Mutation, WriteContext } from "../store.ts";
import {
  activateIntrinsics,
  intrinsicAt,
  pinnedIntrinsic,
} from "./typegraph/intrinsics.ts";
import { listPage, pullPage, revisionsPage } from "./typegraph/pages.ts";
import {
  makeRevision,
  parseRevisionRow,
  resourceFrom,
} from "./typegraph/revision.ts";
import { currentAt, registerIdentity, scopeState } from "./typegraph/scope.ts";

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
  clock?: () => Date;
  beforeCommit?: () => void;
}>;

export type TypeGraphStore = BdpStore &
  Required<Pick<BdpStore, "configureIntrinsics">> &
  Readonly<{ close: () => Promise<void> }>;

// Takes ownership of the backend store and closes it with the returned store.
export async function createTypeGraphStore(
  options: TypeGraphStoreOptions,
): Promise<TypeGraphStore> {
  const { store, call, release } = options.backend;
  async function close(): Promise<void> {
    try {
      await store.close();
    } finally {
      await release?.();
    }
  }
  function transaction<T>(
    run: (tx: GraphTransaction) => Promise<T>,
    mode: TransactionMode,
  ): Promise<T> {
    return call("transaction", () => options.backend.transaction(run, mode));
  }
  try {
    await call("indexes", async () => {
      const { results } = await store.materializeIndexes({
        stopOnError: true,
      });
      for (const result of results) {
        if (result.status === "failed" || result.status === "skipped")
          throw (
            result.error ??
            new AppError(
              "internal",
              `Unable to materialize ${result.indexName}`,
              { cause: result },
            )
          );
      }
    });
    await transaction(async (tx) => {
      const state = await tx.nodes.BdpScopeState.getById(stateId);
      if (state === undefined) {
        await tx.nodes.BdpScopeState.create(
          { key: randomUUID(), ordinal: 0, intrinsicOrdinal: 0 },
          { id: stateId },
        );
      }
    }, "read_write");
  } catch (cause) {
    await close();
    throw cause;
  }

  type MutationInput = Readonly<{
    id: ResourceId;
    command: ResourceCommand;
    context: WriteContext;
    replayKey?: string;
  }>;
  async function mutate({
    id,
    command,
    context,
    replayKey,
  }: MutationInput): Promise<Result<Mutation<Resource | undefined>, Fault>> {
    return transaction(async (tx) => {
      if (replayKey !== undefined) {
        const [existing] = await tx.nodes.BdpRevision.find({
          where: (row) => row.replayKey.eq(replayKey),
          limit: 1,
        });
        if (existing !== undefined)
          return ok({ value: resourceFrom(parseRevisionRow(existing)) });
      }
      const prior = await currentAt(tx, { id });
      const result = planResource({ id, current: prior, command });
      if (!result.ok) return result;
      const plan = result.value;
      if (plan.kind === "unchanged") return ok({ value: plan.resource });
      if (plan.kind === "preview") return ok({ value: undefined });
      const state = await scopeState(tx);
      const at = (options.clock?.() ?? new Date()).toISOString();
      const revision = randomUUID();
      const transactionId = randomUUID();
      const ordinal = state.ordinal + 1;
      const representation = makeRevision({
        plan,
        id,
        prior,
        context,
        at,
        revision,
      });
      if (prior === undefined)
        await registerIdentity(tx, { id, ordinal, source: "durable" });
      await tx.nodes.BdpRevision.create(
        {
          resourceId: id,
          ordinal,
          representation: JSON.stringify(representation),
          transaction: transactionId,
          ...(context.cause === undefined ? {} : { cause: context.cause }),
          ...(context.metadata === undefined ?
            {}
          : { requestMetadata: JSON.stringify(context.metadata) }),
          ...(replayKey === undefined ? {} : { replayKey }),
        },
        { id: revision },
      );
      await tx.nodes.BdpScopeState.update(stateId, { ordinal });
      options.beforeCommit?.();
      return ok({ value: representation, transaction: transactionId });
    }, "read_write");
  }

  function writeRef(
    result: Mutation<Resource | undefined>,
  ): Mutation<Resource["id"]> {
    return {
      ...result,
      value: requireDefined(result.value, "Write revision missing").id,
    };
  }

  return {
    close: () => call("close", close),
    configureIntrinsics: (resources) =>
      transaction(
        (tx) => activateIntrinsics(tx, resources, options.beforeCommit),
        "read_write",
      ),
    get: ({ id, revision }) =>
      transaction(async (tx) => {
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
        const row = await tx.nodes.BdpRevision.getById(
          asNodeId<typeof Revision>(revision),
        );
        return row?.resourceId === id ?
            ok(resourceFrom(parseRevisionRow(row)))
          : err({ code: "resource-not-found" });
      }, "read_only"),
    create: async ({ context, requestedId, resource }) => {
      const id =
        requestedId?.kind === "exact" ?
          requestedId.value
        : resourceIdSchema.parse(
            requestedId === undefined ? randomUUID() : (
              `${requestedId.value}/${randomUUID()}`
            ),
          );
      const { idempotencyKey, ...writeContext } = context;
      return mapResult(
        await mutate({
          id,
          command: { kind: "create", resource },
          context: writeContext,
          ...(idempotencyKey === undefined ?
            {}
          : { replayKey: idempotencyKey }),
        }),
        writeRef,
      );
    },
    put: async ({ id, resource, guards, context }) =>
      mapResult(
        await mutate({
          id,
          command: { kind: "put", resource, guards },
          context,
        }),
        writeRef,
      ),
    patch: async ({ id, patch, guards, context }) =>
      mapResult(
        await mutate({
          id,
          command: { kind: "patch", patch, guards },
          context,
        }),
        writeRef,
      ),
    delete: async ({ id, guards, context, mode = "commit" }) =>
      mapResult(
        await mutate({
          id,
          command: { kind: "delete", guards, mode },
          context,
        }),
        (result) => ({
          ...(result.transaction === undefined ?
            {}
          : { transaction: result.transaction }),
          value: {
            ...(result.value?.id.rev === undefined ?
              {}
            : { rev: result.value.id.rev }),
            cascaded: [],
            dryRun: mode === "dry-run",
          },
        }),
      ),
    list: (input) => transaction((tx) => listPage(tx, input), "read_only"),
    revisions: (input) =>
      transaction((tx) => revisionsPage(tx, input), "read_only"),
    pull: (input) => transaction((tx) => pullPage(tx, input), "read_only"),
  };
}
