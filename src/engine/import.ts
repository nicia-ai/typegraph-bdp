import {
  type Fault,
  isLive,
  type LiveResource,
  type Resource,
} from "../contracts.ts";
import type { ImportConflict, ImportReport } from "../contracts/transfer.ts";
import { canonicalJson, memberOf, toJson } from "../domain/json.ts";
import { definitionOf } from "../domain/packages/resolution.ts";
import { installedTypeOf, withoutLinkSources } from "../domain/references.ts";
import { isReservedId } from "../domain/resource-id.ts";
import { err, ok, requireDefined, type Result } from "../result.ts";
import type { ImportRequest } from "../store.ts";
import { completeState } from "./core-writes.ts";
import { graphProblem } from "./graph-policy.ts";
import {
  nextRevision,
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

export type ImportSource = Readonly<{
  // A workspace holding nothing yet. Planning restarts from one each time a
  // conflict removes a unit.
  open: () => Workspace;
  revision: (id: string, rev: string) => Promise<Resource | undefined>;
}>;

type Numbered = Readonly<{ ordinal: number; record: Resource }>;
type Tally = { created: number; updated: number; unchanged: number };
// The history a restore accepts: its IDs and its distinct pinned revisions.
type Coverage = Readonly<{ identities: Set<string>; revisions: Set<string> }>;
// What one pass over the file found: changes to publish, or the records that
// have to leave before another pass.
type Pass =
  | Readonly<{
      kind: "clean";
      commits: ImportCommit[];
      tally: Tally;
      coverage?: Coverage;
    }>
  | Readonly<{
      kind: "conflicted";
      conflict: ImportConflict;
      // Every record of the unit the conflict removes.
      unit: ReadonlyArray<number>;
    }>;

export async function planImport(
  source: ImportSource,
  request: ImportRequest,
): Promise<Result<ImportPlan, Fault>> {
  const { history, records, conflict: policy } = request;
  const numbered = records.map((record, index) => ({
    ordinal: index + 1,
    record,
  }));
  const units = history ? commitUnits(numbered) : ok(numbered.map((r) => [r]));
  if (!units.ok) return units;
  const skipped = new Set<number>();
  const conflicts: ImportConflict[] = [];
  for (;;) {
    const remaining = units.value.filter(
      (unit) => !unit.some(({ ordinal }) => skipped.has(ordinal)),
    );
    const pass = await (history ?
      restorePass(source, remaining)
    : currentPass(source, { units: remaining, policy }));
    if (pass.kind === "clean") {
      const { created, updated, unchanged } = pass.tally;
      return ok({
        commits: pass.commits,
        report: {
          imported: created + updated + unchanged,
          skipped: skipped.size,
          conflicts: conflicts.toSorted(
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
    conflicts.push(pass.conflict);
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
    for (const ordinal of pass.unit) skipped.add(ordinal);
  }
}

const malformed = (detail: string): Result<never, Fault> =>
  err({ code: "malformed-request", detail });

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

function conflicted(
  { ordinal, record }: Numbered,
  reason: string,
  unit: ReadonlyArray<Numbered>,
): Extract<Pass, { kind: "conflicted" }> {
  const { id, rev } = record.id;
  return {
    kind: "conflicted",
    conflict: {
      ordinal,
      id: { id },
      ...(rev === undefined ? {} : { revision: rev }),
      reason,
    },
    unit: unit.map((item) => item.ordinal),
  };
}

// Why a record cannot become durable state here, whatever its content.
function ineligible({ id, storageClass }: Resource): string | undefined {
  if (id.scope !== undefined && id.scope !== null)
    return "The record belongs to another scope";
  if (isReservedId(id.id)) return "The identity is reserved for the service";
  return storageClass === undefined || storageClass === "durable" ?
      undefined
    : `A backup cannot hold ${storageClass} state`;
}

// The editable state a record leaves here under this scope's definitions.
function admitted(workspace: Workspace, record: LiveResource) {
  const definition = definitionOf(workspace.catalog, {
    type: record.type,
    ...(record.authority === undefined ? {} : { authority: record.authority }),
  });
  if (definition.kind === "missing")
    return err<Fault>({
      code: "validation-failed",
      detail: `${record.type} is not installed under its authority`,
    });
  return completeState(workspace, {
    definition,
    body: withoutLinkSources(workspace.catalog, record).body,
    metadata: record.metadata,
  });
}

// A source revision is evidence about a record, never its revision here.
const IMPORT_SOURCE = "bdp.import.source";

async function currentPass(
  source: ImportSource,
  input: Readonly<{
    units: ReadonlyArray<ReadonlyArray<Numbered>>;
    policy: ImportRequest["conflict"];
  }>,
): Promise<Pass> {
  const { units, policy } = input;
  const workspace = source.open();
  const tally: Tally = { created: 0, updated: 0, unchanged: 0 };
  const numbered = units.flat();
  const latest = new Map<string, Numbered>();
  for (const item of numbered) {
    const { record } = item;
    const { id } = record.id;
    const refuse = (reason: string): Pass => conflicted(item, reason, [item]);
    const reason = ineligible(record);
    if (reason !== undefined) return refuse(reason);
    if (latest.has(id)) return refuse("The file holds this identity twice");
    latest.set(id, item);
    if (!isLive(record))
      return refuse("A current-state backup holds no tombstones");
    const state = admitted(workspace, record);
    if (!state.ok) return refuse(state.error.detail ?? state.error.code);
    const prior = await workspace.head(id);
    if (prior !== undefined && !isLive(prior))
      return refuse("The identity is retired here");
    if (prior !== undefined && stateKey(prior) === stateKey(state.value)) {
      tally.unchanged += 1;
      continue;
    }
    if (prior !== undefined && policy !== "replace")
      return refuse("The identity holds different state here");
    await workspace.stage(
      nextRevision({
        id,
        prior,
        state: state.value,
        facts: workspace.facts,
        inception: "import",
        metadata: { [IMPORT_SOURCE]: sourceOf(record) },
      }),
    );
    if (prior === undefined) tally.created += 1;
    else tally.updated += 1;
  }
  const problem = await graphProblem(workspace);
  if (problem !== undefined) {
    const item = requireDefined(latest.get(problem.id), problem.id);
    const detail = problem.fault.detail ?? problem.fault.code;
    return conflicted(item, detail, [item]);
  }
  const changes = workspace.staged();
  return {
    kind: "clean",
    commits:
      changes.length === 0 ?
        []
      : [{ transaction: workspace.facts.mint(), changes }],
    tally,
  };
}

const sourceOf = ({ id, provenance }: Resource) => ({
  ...(id.rev === undefined ? {} : { revision: id.rev }),
  ...(provenance === undefined ?
    {}
  : { provenance: toJson(provenance) ?? null }),
});

// The stored revision a history record restores: the record without the facts
// its snapshot added and without anything a read computes.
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

function restored(workspace: Workspace, record: Resource): Resource {
  const { current: _current, transaction: _transaction, ...stored } = record;
  return withoutLinkSources(workspace.catalog, {
    ...stored,
    storageClass: "durable",
  });
}

const sameRevision = (left: Resource, right: Resource): boolean =>
  canonicalJson(toJson(left) ?? null) === canonicalJson(toJson(right) ?? null);

async function restorePass(
  source: ImportSource,
  units: ReadonlyArray<ReadonlyArray<Numbered>>,
): Promise<Pass> {
  const workspace = source.open();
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
      const known = await source.revision(id, rev);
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
      await workspace.stage(revision);
      published.set(id, { item, unit });
      tally.created += 1;
    }
    const [first] = unit;
    if (changes.length > 0 && first?.record.transaction !== undefined)
      commits.push({ transaction: first.record.transaction, changes });
  }
  const problem = await graphProblem(workspace);
  if (problem === undefined) return { kind: "clean", commits, tally, coverage };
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
