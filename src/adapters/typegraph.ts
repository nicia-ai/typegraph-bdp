import { randomUUID } from "node:crypto";

import type { Store } from "@nicia-ai/typegraph";

import {
  type Fault,
  isLive,
  LIMITS,
  type LiveResource,
  pageCursorSchema,
  type Resource,
} from "../contracts.ts";
import { isReservedId } from "../domain/resource-id.ts";
import { byId, isPast } from "../domain/sort.ts";
import type { HostPackage } from "../engine/implementation.ts";
import {
  install,
  type Installation,
  VERSIONED_OFFER,
} from "../engine/installation.ts";
import {
  presentCurrent,
  presentEach,
  type Presenter,
  presenterOf,
  viewerOf,
} from "../engine/presenting.ts";
import {
  callEngineOf,
  type CallHooks,
  type TransactionMode,
} from "../engine/run-call.ts";
import { AppError } from "../errors.ts";
import type { graph, GraphTransaction } from "../graph.ts";
import { BUILT_IN_PACKAGES } from "../packages/index.ts";
import { err, ok, requireDefined, type Result } from "../result.ts";
import type { BdpStore, Listing, ListInput, RevisionPage } from "../store.ts";
import { callTransactionOf } from "./typegraph/calls.ts";
import { decodeCursor, encodeCursor } from "./typegraph/cursor.ts";
import {
  acceptSegment,
  TRANSFER_LIFETIME_SECONDS,
} from "./typegraph/import-segments.ts";
import {
  eventsAfter,
  everyLive,
  originsOf,
  readHead,
  readRevision,
  revisionRows,
} from "./typegraph/log.ts";
import {
  archivedRevisions,
  openScope,
  parseStored,
  scopeIdentity,
  scopeState,
} from "./typegraph/state.ts";
import { openExport, runImport } from "./typegraph/transfer.ts";

// A versioned BDP scope kept in the TypeGraph graph of src/graph.ts, on any engine.
//
// Every write is one read_write transaction that appends revisions and call
// frames at the ordinals after the scope's and then advances the scope past
// them. The revision log is also the changefeed. Every read is one read_only
// transaction, so it sees one snapshot, and a paged read of a fixed cut signs
// the ordinal it read at into its cursor.

// What a storage engine contributes: how its TypeGraph store runs a transaction,
// how each call against it is retried and classified, and its lifecycle. A commit
// reads the scope ordinal and writes its successors, so a read_write transaction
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
  // Packages this scope installs beside Set 1 and the built-in ones.
  packages?: ReadonlyArray<HostPackage>;
  // The time a commit records; the system clock when absent.
  clock?: () => Date;
  // Runs inside each committing transaction after its writes. A throw rolls the commit back.
  beforeCommit?: () => void;
}>;

export type TypeGraphStore = Required<BdpStore> &
  Readonly<{ close: () => Promise<void> }>;

// Commits by another process are noticed within this interval.
const FOLLOW_POLL_MS = 1000;

const CAPABILITIES = {
  scope: {
    storageClasses: ["durable"],
    revisionModel: "versioned",
    idModel: "permanent",
    provenance: true,
    adHoc: true,
    aliases: {},
  },
  intrinsics: {
    show: { expand: true },
    list: {},
    revisions: { maxLimit: LIMITS.pageMaximum },
    changes: { sse: true, tracing: true },
    types: {},
    operations: {},
    export: { history: true, dataOnly: true, continuation: true },
    import: {
      history: true,
      dataOnly: true,
      // A file sent in one request meets that request's own limits first.
      dataOnlyLimits: { maxBytes: LIMITS.importTransferBytes },
      atomic: true,
      maxRecords: LIMITS.importRecords,
      maxBytes: LIMITS.importBodyBytes,
      segmented: { minLifetimeSeconds: TRANSFER_LIFETIME_SECONDS },
    },
    call: {},
  },
} as const;

// Takes ownership of the backend store and closes it with the returned store.
export async function createTypeGraphStore(
  options: TypeGraphStoreOptions,
): Promise<TypeGraphStore> {
  const { backend, packages = [], clock = () => new Date() } = options;
  const close = closeOnce(backend);
  const transaction: TypeGraphBackend["transaction"] = (run, mode) =>
    backend.call("transaction", () => backend.transaction(run, mode));
  try {
    const installation = install({
      offer: VERSIONED_OFFER,
      packages: [...BUILT_IN_PACKAGES, ...packages],
    });
    await materializeIndexes(backend);
    const state = await transaction(
      (tx) => openScope(tx, installation),
      "read_write",
    );
    return assemble({
      installation,
      scope: scopeIdentity(state),
      transaction,
      hooks: { clock, mint: randomUUID, beforeCommit: options.beforeCommit },
      close,
    });
  } catch (cause) {
    await close();
    throw cause;
  }
}

function assemble(
  input: Readonly<{
    installation: Installation;
    scope: string;
    transaction: TypeGraphBackend["transaction"];
    hooks: CallHooks;
    close: () => Promise<void>;
  }>,
): TypeGraphStore {
  const { installation, scope, transaction, hooks, close } = input;
  const { catalog, descriptors } = installation;
  const calls = callEngineOf({
    installation,
    hooks,
    transact: (mode, run) => {
      const inScope = (tx: GraphTransaction) =>
        run(callTransactionOf(tx, installation));
      return mode === "read_only" ? read(inScope) : committing(inScope);
    },
  });
  // Shows what one read transaction found, computed from its own snapshot.
  const presenting = (tx: GraphTransaction): Reading => ({
    tx,
    installation,
    present: presenterOf(
      catalog,
      viewerOf({
        catalog,
        now: hooks.clock().toISOString(),
        reader: { live: () => everyLive(tx), origins: () => originsOf(tx) },
      }),
    ),
  });
  const read = <T>(run: (tx: GraphTransaction) => Promise<T>): Promise<T> =>
    transaction(run, "read_only");
  const follow = followCommits(close);
  const committing = async <T>(
    run: (tx: GraphTransaction) => Promise<T>,
  ): Promise<T> => {
    const result = await transaction(run, "read_write");
    follow.committed();
    return result;
  };
  return {
    catalog,
    capabilities: CAPABILITIES,
    descriptors,
    scope,
    get: (request) => read((tx) => readResource(presenting(tx), request)),
    list: (request) =>
      read((tx) => listAt(tx, { installation, hooks, request })),
    revisions: (request) =>
      read((tx) => revisionsPage(presenting(tx), request)),
    changes: {
      read: ({ after, limit, through }) =>
        read(async (tx) => {
          const { epoch, ordinal } = await scopeState(tx);
          const head = through ?? ordinal;
          const items = await eventsAfter(tx, {
            epoch,
            after,
            through: head,
            limit,
          });
          return { epoch, items, head };
        }),
      next: follow.next,
    },
    call: calls,
    export: (request) => openExport(read, { catalog, scope }, request),
    import: (request) => {
      const run = (tx: GraphTransaction) =>
        runImport(tx, { hooks, installation, request });
      return request.dryRun ? read(run) : committing(run);
    },
    importSegment: (segment) =>
      committing((tx) => acceptSegment(tx, { hooks, installation, segment })),
    close: follow.close,
  };
}

type Reading = Readonly<{
  tx: GraphTransaction;
  installation: Installation;
  present: Presenter;
}>;

// An installed ID reads its descriptor, and one whose package is gone is
// retired. Every other ID reads the revision log.
async function readResource(
  { tx, installation: { catalog }, present }: Reading,
  { id, revision }: Parameters<BdpStore["get"]>[0],
): Promise<Result<Resource, Fault>> {
  if (isReservedId(id)) {
    const archived = await archivedRevisions(tx, id);
    const wanted =
      revision === undefined ?
        catalog.descriptors.find((item) => item.id.id === id)
      : archived.find((item) => item.id.rev === revision);
    if (wanted !== undefined) return ok(wanted);
    return err({
      code:
        archived.length > 0 && revision === undefined ?
          "resource-retired"
        : "resource-not-found",
    });
  }
  const found =
    revision === undefined ?
      await readHead(tx, id)
    : await readRevision(tx, { id, rev: revision });
  if (found === undefined) return err({ code: "resource-not-found" });
  return revision === undefined && !isLive(found) ?
      err({ code: "resource-retired" })
    : present(found);
}

// The whole scope at one moment: now, or the log and the clock as an earlier
// read found them.
async function listAt(
  tx: GraphTransaction,
  input: Readonly<{
    installation: Installation;
    hooks: CallHooks;
    request: ListInput;
  }>,
): Promise<Result<Listing, Fault>> {
  const { installation, hooks, request } = input;
  const { at, includeSystem, after, matching, limit = Infinity } = request;
  const { catalog, descriptors } = installation;
  const { key, ordinal } = await scopeState(tx);
  const token = at === undefined ? undefined : pageCursorSchema.parse(at);
  const moment =
    token === undefined ?
      ok({
        read: "list" as const,
        cut: ordinal,
        now: hooks.clock().toISOString(),
        catalog: catalog.digest,
      })
    : decodeCursor({ key, token, read: "list" });
  if (!moment.ok) return moment;
  const { cut, now } = moment.value;
  if (moment.value.catalog !== catalog.digest || cut > ordinal)
    return err({ code: "cursor-expired" });
  const stored = await everyLive(tx, at === undefined ? undefined : cut);
  const present = presenterOf(
    catalog,
    viewerOf({
      catalog,
      now,
      reader: {
        live: () => Promise.resolve(stored),
        origins: () => originsOf(tx),
      },
    }),
  );
  const items: LiveResource[] = [];
  for (const resource of [...stored, ...(includeSystem ? descriptors : [])]
    .filter(({ id }) => isPast(id.id, after))
    .toSorted(byId)) {
    if (items.length >= limit) break;
    // A test reads the computed properties too.
    const shown = await presentCurrent(present, resource);
    if (matching?.(shown) !== false) items.push(shown);
  }
  return ok({ at: encodeCursor(moment.value, key), items });
}

// History oldest first, through the cut its first window read at. An installed
// descriptor's history is the revisions this scope has served it at.
async function revisionsPage(
  { tx, present }: Reading,
  input: Parameters<BdpStore["revisions"] & object>[0],
): Promise<Result<RevisionPage, Fault>> {
  const { id, limit, after: token } = input;
  const state = await scopeState(tx);
  const resumed =
    token === undefined ? undefined : (
      decodeCursor({ key: state.key, token, read: "revisions" })
    );
  if (resumed?.ok === false) return resumed;
  if (resumed !== undefined && resumed.value.id !== id)
    return err({
      code: "invalid-parameter",
      detail: "The cursor continues a different history",
    });
  const archived =
    isReservedId(id) ? await archivedRevisions(tx, id) : undefined;
  const cut = resumed?.value.cut ?? archived?.length ?? state.ordinal;
  const after = resumed?.value.after ?? 0;
  // One past the limit says whether another window remains.
  const rows =
    archived === undefined ?
      (
        await revisionRows(tx, {
          after,
          through: cut,
          limit: limit + 1,
          of: id,
        })
      ).map(({ ordinal, representation }) => ({
        position: ordinal,
        resource: parseStored(representation),
      }))
    : archived
        .map((resource, index) => ({ position: index + 1, resource }))
        .filter(({ position }) => position > after && position <= cut);
  if (rows.length === 0) return err({ code: "resource-not-found" });
  const kept = rows.slice(0, limit);
  const shown = await presentEach(
    present,
    kept.map(({ resource }) => resource),
  );
  if (!shown.ok) return shown;
  const items = shown.value;
  if (rows.length <= limit) return ok({ items });
  const last = requireDefined(kept.at(-1), "A window has no last revision");
  return ok({
    items,
    cursor: encodeCursor(
      { read: "revisions", id, cut, after: last.position },
      state.key,
    ),
  });
}

// Wakes followers when this process commits, and at an interval for commits
// made by another. Closing wakes them all for good.
function followCommits(close: () => Promise<void>): Readonly<{
  committed: () => void;
  next: (signal: AbortSignal) => Promise<void>;
  close: () => Promise<void>;
}> {
  const waiting = new Set<() => void>();
  const wake = (): void => {
    for (const resume of waiting) resume();
  };
  return {
    committed: wake,
    next: (signal) =>
      new Promise((resolve) => {
        if (signal.aborted) {
          resolve();
          return;
        }
        const resume = (): void => {
          clearTimeout(timer);
          waiting.delete(resume);
          signal.removeEventListener("abort", resume);
          resolve();
        };
        const timer = setTimeout(resume, FOLLOW_POLL_MS);
        waiting.add(resume);
        signal.addEventListener("abort", resume);
      }),
    close: async () => {
      wake();
      await close();
    },
  };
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
            { cause: result },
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
