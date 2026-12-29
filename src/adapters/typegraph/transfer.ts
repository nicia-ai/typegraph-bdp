import { type Fault, LIMITS, type Resource } from "../../contracts.ts";
import type {
  DataRequirement,
  ImportReport,
} from "../../contracts/transfer.ts";
import { surveyData } from "../../domain/data-transfer.ts";
import type { Catalog } from "../../domain/packages/catalog.ts";
import { planImport } from "../../engine/import.ts";
import { type Installation, servedAt } from "../../engine/installation.ts";
import { type CallHooks, withDescriptors } from "../../engine/run-call.ts";
import { openWorkspace } from "../../engine/workspace.ts";
import { AppError } from "../../errors.ts";
import type { GraphTransaction, RevisionRow } from "../../graph.ts";
import { err, ok, type Result } from "../../result.ts";
import type {
  ExportRequest,
  ExportSegment,
  ImportRequest,
} from "../../store.ts";
import { callTransactionOf } from "./calls.ts";
import { decodeCursor, encodeCursor } from "./cursor.ts";
import { appendCommits, headRows, readRevision, revisionRows } from "./log.ts";
import {
  advanceScope,
  checkCatalog,
  parseStored,
  scopeIdentity,
  scopeState,
} from "./state.ts";

// Backup and restore. The log only grows, so every batch of an export can read
// the revisions that stood at its cut, however much commits after it.

type Read = <T>(run: (tx: GraphTransaction) => Promise<T>) => Promise<T>;

const BATCH = LIMITS.pageMaximum;

export async function openExport(
  read: Read,
  scope: Readonly<{ catalog: Catalog; scope: string }>,
  request: ExportRequest,
): Promise<Result<ExportSegment, Fault>> {
  const { mode, limit, after: token } = request;
  const history = mode === "history";
  const state = await read(scopeState);
  const resumed =
    token === undefined ? undefined : (
      decodeCursor({ key: state.key, token, read: "export" })
    );
  if (resumed?.ok === false) return resumed;
  const cursor = resumed?.value;
  if (cursor !== undefined && (cursor.mode !== mode || cursor.limit !== limit))
    return err({
      code: "invalid-parameter",
      detail: "An export continues with the controls it started with",
    });
  const cut = cursor?.cut ?? state.ordinal;
  // A continuation reads the cut that its first segment surveyed.
  const requirements =
    mode === "data-only" && cursor === undefined ?
      await requiredBy(read, { ...scope, home: request.home, cut })
    : ok(undefined);
  if (!requirements.ok) return requirements;
  let position = cursor?.after ?? 0;
  let count = cursor?.count ?? 0;
  let finished = false;
  const rowsAfter = (size: number): Promise<ReadonlyArray<RevisionRow>> =>
    read((tx) =>
      history ?
        revisionRows(tx, { after: position, through: cut, limit: size })
      : headRows(tx, { afterOrigin: position, through: cut, limit: size }),
    );
  async function* records(): AsyncGenerator<ReadonlyArray<Resource>> {
    let remaining = limit ?? Number.POSITIVE_INFINITY;
    while (remaining > 0) {
      const size = Math.min(BATCH, remaining);
      const rows = await rowsAfter(size);
      const last = rows.at(-1);
      position = (history ? last?.ordinal : last?.origin) ?? position;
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
      {
        opening: {
          cursor: String(cut),
          changes: { epoch: state.epoch, ordinal: cut },
          ...(requirements.value === undefined ?
            {}
          : { requirements: requirements.value }),
        },
      }
    : {}),
    records: records(),
    closing: () => {
      if (finished) return { count };
      if (limit === undefined)
        throw new AppError("internal", "An export was closed before its end");
      return {
        next: encodeCursor(
          { read: "export", cut, after: position, mode, limit, count },
          state.key,
        ),
      };
    },
  });
}

// What the data at a cut needs installed, or why it cannot travel alone.
async function requiredBy(
  read: Read,
  input: Readonly<{
    catalog: Catalog;
    scope: string;
    home: string | undefined;
    cut: number;
  }>,
): Promise<Result<ReadonlyArray<DataRequirement>, Fault>> {
  const { catalog, scope, home, cut } = input;
  const survey = surveyData(catalog, [
    scope,
    ...(home === undefined ? [] : [home]),
  ]);
  let position = 0;
  for (;;) {
    const rows = await read((tx) =>
      headRows(tx, { afterOrigin: position, through: cut, limit: BATCH }),
    );
    for (const { representation } of rows) {
      const added = survey.add(parseStored(representation));
      if (!added.ok) return added;
    }
    const last = rows.at(-1);
    if (last === undefined || rows.length < BATCH) return survey.finish();
    position = last.origin;
  }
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
  input: Readonly<{
    installation: Installation;
    hooks: CallHooks;
    request: ImportRequest;
  }>,
): Promise<Result<ImportReport, Fault>> {
  const { request, hooks } = input;
  const installation = servedAt(input.installation, request.home);
  const { clock, mint, beforeCommit } = hooks;
  const { catalog } = installation;
  const state = checkCatalog(await scopeState(tx), installation);
  if (!state.ok) return state;
  const at = clock().toISOString();
  const { reader, model } = callTransactionOf(tx, installation);
  const planned = await planImport(
    {
      catalog,
      identity: scopeIdentity(state.value),
      attempt: (run) =>
        run(
          openWorkspace({
            catalog,
            facts: { at, provenance: undefined, mint },
            model,
            reader: withDescriptors(reader, installation),
          }),
        ),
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
  beforeCommit?.();
  return ok(report);
}
