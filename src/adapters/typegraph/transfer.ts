import { type Fault, LIMITS, type Resource } from "../../contracts.ts";
import type { ImportReport } from "../../contracts/transfer.ts";
import { planImport } from "../../engine/import.ts";
import type { Installation } from "../../engine/installation.ts";
import { openWorkspace } from "../../engine/workspace.ts";
import { AppError } from "../../errors.ts";
import type { GraphTransaction, RevisionRow } from "../../graph.ts";
import { err, ok, type Result } from "../../result.ts";
import type {
  ExportRequest,
  ExportSegment,
  ImportRequest,
} from "../../store.ts";
import type { CallHooks } from "./calls.ts";
import { decodeCursor, encodeCursor } from "./cursor.ts";
import {
  appendCommits,
  everyLive,
  originsOf,
  readHead,
  readRevision,
  referrersOf,
  revisionRows,
} from "./log.ts";
import {
  advanceScope,
  checkCatalog,
  parseStored,
  scopeState,
} from "./state.ts";

// Backup and restore. The log only grows, so every batch of an export can read
// the revisions that stood at its cut, however much commits after it.

type Read = <T>(run: (tx: GraphTransaction) => Promise<T>) => Promise<T>;

const BATCH = LIMITS.pageMaximum;

export async function openExport(
  read: Read,
  request: ExportRequest,
): Promise<Result<ExportSegment, Fault>> {
  const { history, limit, after: token } = request;
  const state = await read(scopeState);
  const resumed =
    token === undefined ? undefined : (
      decodeCursor({ key: state.key, token, read: "export" })
    );
  if (resumed?.ok === false) return resumed;
  const cursor = resumed?.value;
  if (
    cursor !== undefined &&
    (cursor.history !== history || cursor.limit !== limit)
  )
    return err({
      code: "invalid-parameter",
      detail: "An export continues with the controls it started with",
    });
  const cut = cursor?.cut ?? state.ordinal;
  let position = cursor?.after ?? 0;
  let count = cursor?.count ?? 0;
  let finished = false;
  const rowsAfter = (size: number): Promise<ReadonlyArray<RevisionRow>> =>
    read((tx) =>
      revisionRows(tx, {
        after: position,
        through: cut,
        limit: size,
        ...(history ? {} : { of: { kind: "heads" } }),
      }),
    );
  async function* records(): AsyncGenerator<ReadonlyArray<Resource>> {
    let remaining = limit ?? Number.POSITIVE_INFINITY;
    while (remaining > 0) {
      const size = Math.min(BATCH, remaining);
      const rows = await rowsAfter(size);
      position = rows.at(-1)?.ordinal ?? position;
      count += rows.length;
      remaining -= rows.length;
      if (rows.length > 0) yield rows.map((row) => recordOf(row, cut, history));
      if (rows.length < size) {
        finished = true;
        return;
      }
    }
    // A segment that ends on its limit closes the file if nothing follows.
    finished = (await rowsAfter(1)).length === 0;
  }
  return ok({
    ...(cursor === undefined ?
      { opening: { cursor: String(cut), changeOrdinal: cut } }
    : {}),
    records: records(),
    closing: () => {
      if (finished) return { count };
      if (limit === undefined)
        throw new AppError("internal", "An export was closed before its end");
      return {
        next: encodeCursor(
          { read: "export", cut, after: position, history, limit, count },
          state.key,
        ),
      };
    },
  });
}

const recordOf = (
  { representation, supersededAt, transaction }: RevisionRow,
  cut: number,
  history: boolean,
): Resource => {
  const resource = parseStored(representation);
  return history ?
      { ...resource, current: supersededAt > cut, transaction }
    : resource;
};

export async function runImport(
  tx: GraphTransaction,
  input: CallHooks &
    Readonly<{ installation: Installation; request: ImportRequest }>,
): Promise<Result<ImportReport, Fault>> {
  const { installation, request, clock, mint } = input;
  const { catalog } = installation;
  const state = checkCatalog(await scopeState(tx), installation);
  if (!state.ok) return state;
  const at = clock().toISOString();
  const planned = await planImport(
    {
      open: () =>
        openWorkspace({
          catalog,
          facts: { at, provenance: undefined, mint },
          reader: {
            head: (id) => readHead(tx, id),
            referrers: (id) => referrersOf(tx, id),
            live: () => everyLive(tx),
            origins: () => originsOf(tx),
          },
        }),
      revision: (id, rev) => readRevision(tx, { id, rev }),
    },
    request,
  );
  if (!planned.ok) return planned;
  const { report, commits } = planned.value;
  if (request.dryRun || commits.length === 0) return ok(report);
  const last = await appendCommits(tx, {
    catalog,
    commits,
    from: state.value.ordinal,
    at,
    correlation: {},
  });
  await advanceScope(tx, last);
  input.beforeCommit?.();
  return ok(report);
}
