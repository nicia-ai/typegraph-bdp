import { type Fault, isLive, type Resource } from "../contracts.ts";
import { checkRequirements, surveyed } from "../domain/data-transfer.ts";
import type { Catalog } from "../domain/packages/catalog.ts";
import { ok, type Result } from "../result.ts";
import type { ImportRequest } from "../store.ts";
import type { Workspace } from "./workspace.ts";

// What a data-only file must satisfy that a whole backup need not. None of it
// yields to a conflict policy.

// The scope a file is imported into.
export type Destination = Readonly<{
  catalog: Catalog;
  // What the scope is called beside the URL it is served at.
  identity?: string;
}>;

type DataFile = Extract<ImportRequest, Readonly<{ mode: "data-only" }>>;

const survey = (
  { catalog, identity }: Destination,
  { source, home }: DataFile,
  records: ReadonlyArray<Resource>,
) =>
  surveyed(catalog, {
    records,
    names: [source, home, identity].filter((name) => name !== undefined),
  });

// Checks the whole file before any record is planned, those that will conflict
// included.
export function checkDataFile(
  destination: Destination,
  request: ImportRequest,
): Result<undefined, Fault> {
  if (request.mode !== "data-only") return ok(undefined);
  const needed = survey(destination, request, request.records);
  return needed.ok ?
      checkRequirements(needed.value, request.requirements)
    : needed;
}

// Why the records this scope accepted cannot stand without those it refused.
export function strandedFault(
  destination: Destination,
  input: Readonly<{
    request: ImportRequest;
    accepted: ReadonlyArray<Resource>;
  }>,
): Fault | undefined {
  const { request, accepted } = input;
  if (request.mode !== "data-only") return undefined;
  const kept = survey(destination, request, accepted);
  return kept.ok ? undefined : kept.error;
}

// A scope closed to ad hoc resources takes no new one.
export async function admissionFault(
  workspace: Workspace,
  records: ReadonlyArray<Resource>,
): Promise<Fault | undefined> {
  if (workspace.model.adHoc) return undefined;
  for (const { id, authority } of records) {
    if (authority !== undefined) continue;
    const prior = await workspace.head(id.id);
    if (prior === undefined || !isLive(prior) || prior.authority !== undefined)
      return {
        code: "capability-not-supported",
        detail: `${id.id} is ad hoc, and this scope admits no such type`,
      };
  }
  return undefined;
}
