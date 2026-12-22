import { type Fault, isLive, LIMITS, type LiveResource } from "../contracts.ts";
import type { TypeRef } from "../contracts/model.ts";
import { CORE, coreMember } from "../domain/packages/authorities.ts";
import { isSubtype } from "../domain/packages/catalog.ts";
import { typeKey } from "../domain/packages/relationships.ts";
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

const typeRefOf = ({ type, authority }: LiveResource): TypeRef => ({
  type,
  ...(authority === undefined ? {} : { authority }),
});

const isAlias = ({ type, authority }: TypeRef): boolean =>
  authority === CORE && type === coreMember.alias;

export async function graphProblem(
  workspace: Workspace,
): Promise<GraphProblem | undefined> {
  for (const { resource } of workspace.staged()) {
    const { id } = resource.id;
    const found =
      (isLive(resource) ?
        ((await ownerProblem(workspace, resource)) ??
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
  { pointer, target, relationship, to }: Occurrence,
): Promise<Fault | undefined> {
  const { catalog } = workspace;
  const { types } = catalog;
  const id = localTarget(target);
  if (isAlias(typeRefOf(owner))) {
    if (id === undefined)
      return refuse(pointer, "an alias names a resource of its own scope");
    const named = await workspace.head(id);
    return (
        id === owner.id.id ||
          (named !== undefined && isLive(named) && isAlias(typeRefOf(named)))
      ) ?
        refuse(pointer, "an alias cannot name another alias")
      : undefined;
  }
  if (relationship?.abstract === true)
    return refuse(pointer, `${relationship.type.type} is abstract`);
  const wanted = relationship?.target ?? to;
  if (wanted === undefined) return undefined;
  if (
    relationship !== undefined &&
    (id === undefined || target.rev !== undefined)
  )
    return refuse(
      pointer,
      "a managed target is an unpinned reference within this scope",
    );
  const found = id === undefined ? undefined : await workspace.head(id);
  if (found === undefined || !isLive(found))
    // An ordinary reference may dangle whatever type it asks for.
    return relationship === undefined ? undefined : (
        {
          code: "referential-integrity",
          detail: `body${pointer} names no live resource`,
        }
      );
  return isSubtype({ types, type: typeRefOf(found), ancestor: wanted }) ?
      undefined
    : refuse(pointer, `the target must be a ${wanted.type}`);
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
            detail: `${owner.id.id} still links to ${id}`,
          },
        };
    }
  return undefined;
}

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
          detail: `${owner.id.id} is deleted by ${registered}, which a cascade does not run`,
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
      const link = linksTo(workspace, owner, id).find(
        ({ relationship }) => relationship !== undefined,
      );
      if (link !== undefined)
        return {
          code: "referential-integrity",
          detail: `${owner.id.id} still links to ${id} at body${link.pointer}`,
        };
    }
  return undefined;
}
