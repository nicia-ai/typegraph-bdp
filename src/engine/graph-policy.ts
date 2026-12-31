import {
  type Fault,
  isLive,
  LIMITS,
  type LiveResource,
  type ResourceRef,
} from "../contracts.ts";
import type { TypeRef } from "../contracts/model.ts";
import { canonicalJson, toJson } from "../domain/json.ts";
import { CORE, isAlias } from "../domain/packages/authorities.ts";
import { isSubtype } from "../domain/packages/descriptors.ts";
import { typeKey } from "../domain/packages/schemas.ts";
import {
  installedTypeOf,
  localTarget,
  type Occurrence,
  occurrencesOf,
} from "../domain/references.ts";
import { err, ok, requireDefined, type Result } from "../result.ts";
import type { Workspace } from "./workspace.ts";

// Checks the complete graph a transaction would leave, for every owner and
// target it touches. Untouched links held before and hold after.

export type GraphProblem = Readonly<{ id: string; fault: Fault }>;

// A faithful restore keeps every reference as it was, so it assigns none.
export async function graphProblem(
  workspace: Workspace,
  assignments: "checked" | "preserved" = "checked",
): Promise<GraphProblem | undefined> {
  for (const { resource } of workspace.staged()) {
    const { id } = resource.id;
    const found =
      (isLive(resource) ?
        ((await ownerProblem(workspace, resource)) ??
        (assignments === "checked" ?
          await assignmentProblem(workspace, resource)
        : undefined) ??
        (await invariantProblem(workspace, resource)))
      : undefined) ?? (await targetProblem(workspace, id));
    if (found !== undefined) return found;
  }
  return undefined;
}

async function ownerProblem(
  workspace: Workspace,
  owner: LiveResource,
): Promise<GraphProblem | undefined> {
  const { id } = owner.id;
  const occurrences = occurrencesOf(workspace.catalog, owner);
  for (const occurrence of occurrences) {
    const fault =
      (await endpointFault(workspace, owner, occurrence)) ??
      (await familyFault(workspace, { owner, occurrence, occurrences }));
    if (fault !== undefined) return { id, fault };
  }
  return undefined;
}

// A new ordinary reference that names the type it wants must find it, and a new
// alias must name something. One the resource already held under the same demand
// is not asked again.
async function assignmentProblem(
  workspace: Workspace,
  owner: LiveResource,
): Promise<GraphProblem | undefined> {
  const { catalog } = workspace;
  const { id } = owner.id;
  const keyOf = ({ path, target, to }: Occurrence): string =>
    canonicalJson(
      toJson([path, localTarget(target), target.scope, target.rev, to]) ?? null,
    );
  const before = await workspace.prior(id);
  const held = new Set(
    before === undefined || !isLive(before) ?
      []
    : occurrencesOf(catalog, before).map(keyOf),
  );
  for (const occurrence of occurrencesOf(catalog, owner)) {
    const { target, to, pointer } = occurrence;
    const naming = isAlias(owner);
    if ((to === undefined && !naming) || held.has(keyOf(occurrence))) continue;
    const named = await referenced(workspace, target);
    if (
      named === undefined ||
      (to !== undefined &&
        !isSubtype({ types: catalog.types, type: named, ancestor: to }))
    )
      return {
        id,
        fault: {
          code: "referential-integrity",
          detail: `body${pointer} does not name a ${to?.type ?? "resource"}`,
        },
      };
  }
  return undefined;
}

// The live resource a reference finds here, at its pin where it has one.
async function referenced(
  workspace: Workspace,
  target: ResourceRef,
): Promise<LiveResource | undefined> {
  const id = localTarget(target);
  if (id === undefined) return undefined;
  const found =
    target.rev === undefined ?
      await workspace.head(id)
    : await workspace.revision(id, target.rev);
  return found !== undefined && isLive(found) ? found : undefined;
}

async function invariantProblem(
  workspace: Workspace,
  resource: LiveResource,
): Promise<GraphProblem | undefined> {
  const { invariants = [] } =
    installedTypeOf(workspace.catalog, resource) ?? {};
  for (const invariant of invariants) {
    const fault = invariant(resource, await workspace.view());
    if (fault !== undefined) return { id: resource.id.id, fault };
  }
  return undefined;
}

const refuse = (pointer: string, detail: string): Fault => ({
  code: "validation-failed",
  detail: `body${pointer}: ${detail}`,
});

async function endpointFault(
  workspace: Workspace,
  owner: LiveResource,
  { pointer, target, relationship }: Occurrence,
): Promise<Fault | undefined> {
  const { catalog } = workspace;
  const { types } = catalog;
  const id = localTarget(target);
  if (isAlias(owner)) {
    if (id === undefined)
      return refuse(pointer, "an alias names a resource of its own scope");
    const named = await referenced(workspace, target);
    return id === owner.id.id || (named !== undefined && isAlias(named)) ?
        refuse(pointer, "an alias cannot name another alias")
      : undefined;
  }
  if (relationship === undefined) return undefined;
  if (relationship.abstract)
    return refuse(pointer, `${relationship.type.type} is abstract`);
  if (id === undefined || target.rev !== undefined)
    return refuse(
      pointer,
      "a managed target is an unpinned reference within this scope",
    );
  const found = await workspace.head(id);
  if (found === undefined || !isLive(found))
    return {
      code: "referential-integrity",
      detail: `body${pointer} names no live resource`,
    };
  const ancestor = relationship.target;
  return isSubtype({ types, type: found, ancestor }) ? undefined : (
      refuse(pointer, `the target must be a ${ancestor.type}`)
    );
}

// Each family a link belongs to applies its own policy to it and to every
// descendant's occurrences.
async function familyFault(
  workspace: Workspace,
  input: Readonly<{
    owner: LiveResource;
    occurrence: Occurrence;
    occurrences: ReadonlyArray<Occurrence>;
  }>,
): Promise<Fault | undefined> {
  const { owner, occurrence, occurrences } = input;
  const target = localTarget(occurrence.target);
  if (occurrence.relationship === undefined || target === undefined)
    return undefined;
  for (const family of occurrence.relationship.families) {
    const { policy } = requireDefined(
      workspace.catalog.relationships.get(typeKey(family)),
      "An uninstalled relationship family",
    );
    const violated = (detail: string): Fault => ({
      code: "referential-integrity",
      detail: `body${occurrence.pointer}: ${family.type} ${detail}`,
    });
    const same = occurrences.filter(
      (other) =>
        belongsTo(other, family) && localTarget(other.target) === target,
    );
    if (policy.unique && same.length > 1)
      return violated("links a pair of resources once");
    if (target === owner.id.id) {
      // Nothing stored elsewhere could make this link valid.
      if (!policy.reflexive || policy.acyclic)
        return refuse(
          occurrence.pointer,
          `${family.type} cannot link a resource to itself`,
        );
    } else if (
      policy.acyclic &&
      (await reaches(workspace, { family, from: target, to: owner.id.id }))
    )
      return violated("cannot form a cycle");
  }
  return undefined;
}

const belongsTo = ({ relationship }: Occurrence, family: TypeRef): boolean =>
  relationship?.families.some((item) => typeKey(item) === typeKey(family)) ===
  true;

async function reaches(
  workspace: Workspace,
  input: Readonly<{ family: TypeRef; from: string; to: string }>,
): Promise<boolean> {
  const { family, from, to } = input;
  const seen = new Set<string>();
  const waiting = [from];
  for (let id = waiting.pop(); id !== undefined; id = waiting.pop()) {
    if (id === to) return true;
    if (seen.has(id)) continue;
    seen.add(id);
    const resource = await workspace.head(id);
    if (resource === undefined || !isLive(resource)) continue;
    for (const occurrence of occurrencesOf(workspace.catalog, resource)) {
      const next = localTarget(occurrence.target);
      if (next !== undefined && belongsTo(occurrence, family))
        waiting.push(next);
    }
  }
  return false;
}

// A resource that was retired, retyped or made an alias must leave every link
// that still names it valid.
async function targetProblem(
  workspace: Workspace,
  id: string,
): Promise<GraphProblem | undefined> {
  for (const owner of await owners(workspace, id))
    for (const occurrence of linksTo(workspace, owner, id)) {
      const fault = await endpointFault(workspace, owner, occurrence);
      if (fault !== undefined)
        return {
          id,
          fault: {
            code: "referential-integrity",
            detail: LINKED,
          },
        };
    }
  return undefined;
}

// The same words whoever holds the link, so a refusal names no blocker.
const LINKED = "A managed link still needs this resource";

// The live resources that hold a reference to an identity, their own aside.
async function owners(
  workspace: Workspace,
  id: string,
): Promise<ReadonlyArray<LiveResource>> {
  const found: LiveResource[] = [];
  for (const owner of await workspace.referrers(id)) {
    const resource = owner === id ? undefined : await workspace.head(owner);
    if (resource !== undefined && isLive(resource)) found.push(resource);
  }
  return found;
}

const linksTo = (
  { catalog }: Workspace,
  owner: LiveResource,
  id: string,
): ReadonlyArray<Occurrence> =>
  occurrencesOf(catalog, owner).filter(
    ({ target }) => localTarget(target) === id,
  );

// A resource and everything that retires with it, each once and the resource
// first.
export async function retirementSet(
  workspace: Workspace,
  root: LiveResource,
): Promise<Result<ReadonlyArray<LiveResource>, Fault>> {
  const { catalog } = workspace;
  const affected = new Map([[root.id.id, root]]);
  for (const target of affected.values()) {
    const { id } = target.id;
    for (const owner of await owners(workspace, id)) {
      const { retiresWith = [], writes } =
        installedTypeOf(catalog, owner) ?? {};
      const follows = linksTo(workspace, owner, id).some(({ path }) =>
        retiresWith.some((follow) => follow({ property: path, target })),
      );
      if (!follows || affected.has(owner.id.id)) continue;
      const registered = writes?.delete;
      if (
        registered !== undefined &&
        catalog.operations.get(registered)?.authority !== CORE
      )
        return err({
          code: "capability-not-supported",
          detail:
            "Something attached to this is deleted by an operation of its own, which a cascade does not run",
        });
      affected.set(owner.id.id, owner);
      if (affected.size > LIMITS.resultMaximum)
        return err({
          code: "limit-exceeded",
          detail: `More than ${LIMITS.resultMaximum} resources would be retired`,
        });
    }
  }
  return ok([...affected.values()]);
}

// Whether retiring a whole set would leave a managed link naming one of them.
// The links they hold go with them.
export async function retirementFault(
  workspace: Workspace,
  affected: ReadonlyArray<LiveResource>,
): Promise<Fault | undefined> {
  const retired = new Set(affected.map(({ id }) => id.id));
  for (const id of retired)
    for (const owner of await owners(workspace, id)) {
      if (retired.has(owner.id.id)) continue;
      const isManaged = linksTo(workspace, owner, id).some(
        ({ relationship }) => relationship !== undefined,
      );
      if (isManaged)
        return {
          code: "referential-integrity",
          detail: LINKED,
        };
    }
  return undefined;
}
