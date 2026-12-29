import {
  type Fault,
  isLive,
  type LiveResource,
  metadataSchema,
  type Resource,
} from "../contracts.ts";
import type { ImportConflict, ImportReport } from "../contracts/transfer.ts";
import { malformed } from "../domain/fault.ts";
import { canonicalJson, memberOf, toJson } from "../domain/json.ts";
import { definitionOf } from "../domain/packages/resolution.ts";
import {
  installedTypeOf,
  localized,
  withoutHome,
} from "../domain/references.ts";
import { isReservedId } from "../domain/resource-id.ts";
import { err, ok, requireDefined, type Result } from "../result.ts";
import type { ImportRequest } from "../store.ts";
import { completeState } from "./core-writes.ts";
import {
  admissionFault,
  checkDataFile,
  type Destination,
  strandedFault,
} from "./data-import.ts";
import { graphProblem } from "./graph-policy.ts";
import {
  nextState,
  type StagedChange,
  stateKey,
  type Workspace,
} from "./workspace.ts";

// Plans a whole backup against the destination. Every unit is checked before
// any is published, so an import commits all of its accepted records or none.

// The changes that share one transaction token in the destination's log.
type ImportCommit = Readonly<{
  transaction: string;
  changes: ReadonlyArray<StagedChange>;
}>;
export type ImportPlan = Readonly<{
  report: ImportReport;
  commits: ReadonlyArray<ImportCommit>;
}>;

export type ImportSource = Destination &
  Readonly<{
    // Runs one pass over a workspace holding nothing yet. Planning makes another
    // when a conflict only shows once others are staged. A pass that is not clean
    // leaves nothing behind.
    attempt: (run: (workspace: Workspace) => Promise<Pass>) => Promise<Pass>;
    // Where a record goes among the others of a current-state file, for a store
    // that takes one resource only after another it refers to.
    rank?: (record: Resource) => number;
    // A stored revision, in a scope that restores history.
    revision?: (id: string, rev: string) => Promise<Resource | undefined>;
  }>;

type Numbered = Readonly<{ ordinal: number; record: Resource }>;
type Tally = { created: number; updated: number; unchanged: number };
// The history a restore accepts: its IDs and its distinct pinned revisions.
type Coverage = Readonly<{ identities: Set<string>; revisions: Set<string> }>;
type Refusal = Readonly<{
  conflict: ImportConflict;
  // Every record of the unit the conflict removes.
  unit: ReadonlyArray<number>;
}>;
// What one pass over the file found: the units it refused and what the others
// publish, or a conflict that calls for another pass without its unit.
export type Pass = Readonly<{ refused: ReadonlyArray<Refusal> }> &
  (
    | Readonly<{
        kind: "clean";
        commits: ReadonlyArray<ImportCommit>;
        tally: Readonly<Tally>;
        // Records that took the place of what was here.
        replaced?: ReadonlyArray<ImportConflict>;
        coverage?: Coverage;
      }>
    | Readonly<{ kind: "conflicted" }>
    // Nothing of the file may enter, whatever the conflict policy.
    | Readonly<{ kind: "unsafe"; fault: Fault }>
  );

export async function planImport(
  source: ImportSource,
  request: ImportRequest,
): Promise<Result<ImportPlan, Fault>> {
  const { records, conflict: policy, home } = request;
  const history = request.mode === "history";
  const numbered = records.map((record, index) => ({
    ordinal: index + 1,
    record: { ...record, id: withoutHome({ home }, record.id) },
  }));
  const rank = source.rank ?? (() => 0);
  const repeated = history ? undefined : repeatedRecord(numbered);
  if (repeated !== undefined)
    return err({
      code: "invalid-parameter",
      detail: `Records ${repeated.join(" and ")} hold the same identity`,
    });
  const checked = checkDataFile(source, request);
  if (!checked.ok) return checked;
  const units =
    history ?
      commitUnits(numbered)
    : ok(
        numbered
          .toSorted((left, right) => rank(left.record) - rank(right.record))
          .map((item) => [item]),
      );
  if (!units.ok) return units;
  const skipped = new Set<number>();
  const conflicts: ImportConflict[] = [];
  for (;;) {
    const remaining = units.value.filter(
      (unit) => !unit.some(({ ordinal }) => skipped.has(ordinal)),
    );
    const pass = await source.attempt((workspace) =>
      history ?
        restorePass(workspace, { units: remaining, source })
      : currentPass(workspace, { units: remaining, request, source }),
    );
    if (pass.kind === "unsafe") return err(pass.fault);
    for (const { conflict, unit } of pass.refused) {
      conflicts.push(conflict);
      for (const ordinal of unit) skipped.add(ordinal);
    }
    if (pass.kind === "clean") {
      const { created, updated, unchanged } = pass.tally;
      return ok({
        commits: pass.commits,
        report: {
          imported: created + updated + unchanged,
          skipped: skipped.size,
          conflicts: [...conflicts, ...(pass.replaced ?? [])].toSorted(
            (left, right) => left.ordinal - right.ordinal,
          ),
          ...(history ?
            {
              identities: pass.coverage?.identities.size ?? 0,
              revisions: pass.coverage?.revisions.size ?? 0,
            }
          : { created, updated, unchanged }),
        },
      });
    }
    if (policy !== "skip")
      return ok({
        commits: [],
        report: {
          imported: 0,
          skipped: 0,
          conflicts,
          ...(history ?
            { identities: 0, revisions: 0 }
          : { created: 0, updated: 0, unchanged: 0 }),
        },
      });
  }
}

// The positions of the first two records of one identity.
function repeatedRecord(
  numbered: ReadonlyArray<Numbered>,
): readonly [number, number] | undefined {
  const seen = new Map<string, number>();
  for (const { ordinal, record } of numbered) {
    const key = JSON.stringify([record.id.scope, record.id.id]);
    const first = seen.get(key);
    if (first !== undefined) return [first, ordinal];
    seen.set(key, ordinal);
  }
  return undefined;
}

// The source commits of a history file, each contiguous, with one head marked
// per identity.
function commitUnits(
  numbered: ReadonlyArray<Numbered>,
): Result<ReadonlyArray<ReadonlyArray<Numbered>>, Fault> {
  const units: Numbered[][] = [];
  const seen = new Set<string>();
  const heads = new Map<string, number>();
  let open: string | undefined;
  for (const item of numbered) {
    const { ordinal, record } = item;
    const { transaction, current } = record;
    if (transaction === undefined || record.id.rev === undefined)
      return malformed(`Record ${ordinal} does not name its source commit`);
    if (current === undefined)
      return malformed(`Record ${ordinal} does not say whether it is a head`);
    heads.set(record.id.id, (heads.get(record.id.id) ?? 0) + (current ? 1 : 0));
    if (transaction === open) units.at(-1)?.push(item);
    else {
      if (seen.has(transaction))
        return malformed(`Record ${ordinal} resumes an earlier source commit`);
      seen.add(transaction);
      open = transaction;
      units.push([item]);
    }
  }
  const ambiguous = [...heads].find(([, count]) => count !== 1);
  return ambiguous === undefined ?
      ok(units)
    : malformed(`${ambiguous[0]} needs exactly one head`);
}

function refusalOf(
  { ordinal, record }: Numbered,
  reason: string,
  unit: ReadonlyArray<Numbered>,
): Refusal {
  const { id, rev } = record.id;
  return {
    conflict: {
      ordinal,
      id: { id },
      ...(rev === undefined ? {} : { revision: rev }),
      reason,
    },
    unit: unit.map((item) => item.ordinal),
  };
}

const conflicted = (
  item: Numbered,
  reason: string,
  unit: ReadonlyArray<Numbered>,
): Pass => ({
  kind: "conflicted",
  refused: [refusalOf(item, reason, unit)],
});

const unsafePass = (fault: Fault): Pass => ({
  kind: "unsafe",
  refused: [],
  fault,
});

// Why a record cannot become durable state here, whatever its content.
function ineligible({ id, storageClass }: Resource): string | undefined {
  if (id.scope !== undefined) return "The record belongs to another scope";
  if (isReservedId(id.id)) return "The identity is reserved for the service";
  return storageClass === undefined || storageClass === "durable" ?
      undefined
    : `A backup cannot hold ${storageClass} state`;
}

// A record's body with its references to this scope spelled as stored ones are.
function localBody(
  { catalog }: Workspace,
  { body, ...record }: LiveResource,
): LiveResource["body"] {
  const type = installedTypeOf(catalog, record);
  return type === undefined ? body : (
      (localized(catalog, type.schema, body) ?? body)
    );
}

// The editable state a record leaves here under this scope's definitions.
function admitted(workspace: Workspace, record: LiveResource) {
  const definition = definitionOf(workspace.catalog, record);
  if (definition.kind === "missing")
    return err<Fault>({
      code: "validation-failed",
      detail: `${record.type} is not installed under its authority`,
    });
  return completeState(workspace, {
    definition,
    body: localBody(workspace, record),
    metadata: record.metadata,
  });
}

// A source revision is evidence about a record, never its revision here.
const IMPORT_SOURCE = "bdp.import.source";

async function currentPass(
  workspace: Workspace,
  input: Readonly<{
    units: ReadonlyArray<ReadonlyArray<Numbered>>;
    request: ImportRequest;
    source: ImportSource;
  }>,
): Promise<Pass> {
  const { units, request, source } = input;
  const { conflict: policy, mode } = request;
  const closed =
    mode === "data-only" ?
      await admissionFault(
        workspace,
        units.flat().map(({ record }) => record),
      )
    : undefined;
  if (closed !== undefined) return unsafePass(closed);
  const tally: Tally = { created: 0, updated: 0, unchanged: 0 };
  const accepted = new Map<string, Numbered>();
  const refused: Refusal[] = [];
  const replaced: ImportConflict[] = [];
  for (const item of units.flat()) {
    const { record } = item;
    const { id } = record.id;
    const planned = await planRecord(workspace, { record, policy });
    if (!planned.ok) {
      const refusal = refusalOf(item, planned.error, [item]);
      if (policy !== "skip") return { kind: "conflicted", refused: [refusal] };
      refused.push(refusal);
      continue;
    }
    accepted.set(id, item);
    const { outcome, resource, replaces } = planned.value;
    tally[outcome] += 1;
    if (replaces !== undefined)
      replaced.push(refusalOf(item, replaces, [item]).conflict);
    if (resource === undefined) continue;
    const kept = await workspace.stage(resource);
    if (!kept.ok)
      return {
        kind: "conflicted",
        refused: [
          ...refused,
          refusalOf(item, kept.error.detail ?? kept.error.code, [item]),
        ],
      };
  }
  const problem = await graphProblem(workspace);
  if (problem !== undefined) {
    if (mode === "data-only" && problem.fault.code === "referential-integrity")
      return unsafePass(problem.fault);
    const item = requireDefined(accepted.get(problem.id), problem.id);
    const detail = problem.fault.detail ?? problem.fault.code;
    return {
      kind: "conflicted",
      refused: [...refused, refusalOf(item, detail, [item])],
    };
  }
  const stranded = strandedFault(source, {
    request,
    accepted: [...accepted.values()].map(({ record }) => record),
  });
  if (stranded !== undefined) return unsafePass(stranded);
  const changes = workspace.staged();
  return {
    kind: "clean",
    refused,
    commits:
      changes.length === 0 ?
        []
      : [{ transaction: workspace.facts.mint(), changes }],
    tally,
    replaced,
  };
}

// What one record of a current-state file does here, or why it cannot.
async function planRecord(
  workspace: Workspace,
  input: Readonly<{ record: Resource; policy: ImportRequest["conflict"] }>,
): Promise<
  Result<
    Readonly<{
      outcome: keyof Tally;
      resource?: Resource;
      // What stood here that this record takes the place of.
      replaces?: string;
    }>,
    string
  >
> {
  const { record, policy } = input;
  const { id } = record.id;
  const reason = ineligible(record);
  if (reason !== undefined) return err(reason);
  if (!isLive(record)) return err("A current-state backup holds no tombstones");
  const prior = await workspace.head(id);
  const kept = restoredBody(workspace, { record, prior });
  if (!kept.ok) return err(kept.error.detail ?? kept.error.code);
  const state = admitted(workspace, { ...record, body: kept.value });
  if (!state.ok) return err(state.error.detail ?? state.error.code);
  const { catalog } = workspace;
  if (
    prior !== undefined &&
    isLive(prior) &&
    stateKey(catalog, prior) === stateKey(catalog, state.value)
  )
    return ok({ outcome: "unchanged" });
  const replaces =
    prior === undefined ? undefined
    : isLive(prior) ? "The identity holds different state here"
    : "The identity is retired here";
  if (replaces !== undefined && policy !== "replace") return err(replaces);
  return ok({
    ...(replaces === undefined ? {} : { replaces }),
    outcome: prior === undefined ? "created" : "updated",
    resource: nextState(workspace, {
      id,
      prior,
      state: state.value,
      restored: { creation: record.provenance?.creation },
      metadata: { [IMPORT_SOURCE]: sourceOf(record) },
    }),
  });
}

// The body a record leaves here once its type has said what a backup restores.
function restoredBody(
  { catalog, facts }: Workspace,
  input: Readonly<{ record: LiveResource; prior: Resource | undefined }>,
): Result<LiveResource["body"], Fault> {
  const { record, prior } = input;
  const current = prior !== undefined && isLive(prior) ? prior : undefined;
  const supplied = metadataSchema.safeParse(record.body);
  if (!supplied.success) return ok(record.body);
  let body = supplied.data;
  for (const restore of installedTypeOf(catalog, record)?.restores ?? []) {
    const kept = restore(body, { current, at: facts.at });
    if (!kept.ok) return kept;
    body = kept.value;
  }
  return ok(body);
}

const sourceOf = ({ id, provenance }: Resource) => ({
  ...(id.rev === undefined ? {} : { revision: id.rev }),
  ...(provenance === undefined ?
    {}
  : { provenance: toJson(provenance) ?? null }),
});

// History below a head is stored without a check of its whole state, so a
// computed value has to be caught by name.
function suppliedComputed(
  { catalog }: Workspace,
  record: Resource,
): string | undefined {
  return installedTypeOf(catalog, record)?.schema.properties.find(
    ({ name, access }) =>
      access === "computed" && memberOf(record.body, name) !== undefined,
  )?.name;
}

// The stored revision a history record restores: the record without the facts
// its snapshot added.
function restored(workspace: Workspace, record: Resource): Resource {
  const { current: _current, transaction: _transaction, ...stored } = record;
  return isLive(stored) ?
      {
        ...stored,
        body: localBody(workspace, stored),
        storageClass: "durable",
      }
    : { ...stored, storageClass: "durable" };
}

const sameRevision = (left: Resource, right: Resource): boolean =>
  canonicalJson(toJson(left) ?? null) === canonicalJson(toJson(right) ?? null);

async function restorePass(
  workspace: Workspace,
  input: Readonly<{
    units: ReadonlyArray<ReadonlyArray<Numbered>>;
    source: ImportSource;
  }>,
): Promise<Pass> {
  const { units, source } = input;
  const tally: Tally = { created: 0, updated: 0, unchanged: 0 };
  const coverage: Coverage = { identities: new Set(), revisions: new Set() };
  const commits: ImportCommit[] = [];
  const published = new Map<
    string,
    Readonly<{ item: Numbered; unit: ReadonlyArray<Numbered> }>
  >();
  for (const unit of units) {
    const changes: StagedChange[] = [];
    for (const item of unit) {
      const { record } = item;
      const { id, rev = "" } = record.id;
      const reason = ineligible(record);
      if (reason !== undefined) return conflicted(item, reason, unit);
      const supplied = suppliedComputed(workspace, record);
      if (supplied !== undefined)
        return conflicted(
          item,
          `body/${supplied} is computed and cannot be supplied`,
          unit,
        );
      const revision = restored(workspace, record);
      coverage.identities.add(id);
      coverage.revisions.add(JSON.stringify([id, rev]));
      const known = await source.revision?.(id, rev);
      if (known !== undefined) {
        if (!sameRevision(known, revision))
          return conflicted(item, "The revision holds different state", unit);
        tally.unchanged += 1;
        continue;
      }
      const head = await workspace.head(id);
      if (head !== undefined && head.id.rev !== previousOf(record))
        return conflicted(item, "The revision does not extend this head", unit);
      if (record.current === true && isLive(record)) {
        const state = admitted(workspace, record);
        if (!state.ok)
          return conflicted(item, state.error.detail ?? state.error.code, unit);
      }
      changes.push({ change: changeOf(head, revision), resource: revision });
      const kept = await workspace.stage(revision);
      if (!kept.ok)
        return conflicted(item, kept.error.detail ?? kept.error.code, unit);
      published.set(id, { item, unit });
      tally.created += 1;
    }
    const [first] = unit;
    if (changes.length > 0 && first?.record.transaction !== undefined)
      commits.push({ transaction: first.record.transaction, changes });
  }
  const problem = await graphProblem(workspace, "preserved");
  if (problem === undefined)
    return { kind: "clean", refused: [], commits, tally, coverage };
  const { item, unit } = requireDefined(published.get(problem.id), problem.id);
  return conflicted(item, problem.fault.detail ?? problem.fault.code, unit);
}

const previousOf = (record: Resource): string | undefined =>
  record.provenance?.previousRevision;

function changeOf(
  prior: Resource | undefined,
  next: Resource,
): StagedChange["change"] {
  if (!isLive(next)) return "deleted";
  return prior === undefined || !isLive(prior) ? "created" : "updated";
}
