import {
  type Fault,
  isLive,
  type JsonValue,
  type Resource,
  resourceRefSchema,
} from "../contracts.ts";
import type { DeclaredType, TypeRef } from "../contracts/model.ts";
import type { DataRequirement } from "../contracts/transfer.ts";
import { ok, requireDefined, type Result } from "../result.ts";
import { compareCodeUnits } from "./compare.ts";
import { refuse } from "./fault.ts";
import { sameJson, toJson } from "./json.ts";
import type { Catalog } from "./packages/catalog.ts";
import { isSubtype } from "./packages/descriptors.ts";
import {
  declaredReferences,
  installedTypeOf,
  localTarget,
  occurrencesOf,
} from "./references.ts";
import { isReservedId } from "./resource-id.ts";

// What a file of data alone may hold: resources whose types both sides have
// installed alike, referring only to each other or to other scopes.

const unsafe = (detail: string): Result<never, Fault> =>
  refuse("referential-integrity", detail);

// A scope URL however its host, port or last slash is spelled.
function spelled(scope: string): string {
  if (!URL.canParse(scope)) return scope;
  const { href } = new URL(scope);
  return href.endsWith("/") ? href : `${href}/`;
}

export type DataSurvey = Readonly<{
  add: (resource: Resource) => Result<undefined, Fault>;
  // What the resources added need installed, once every reference between them
  // is known to be met.
  finish: () => Result<ReadonlyArray<DataRequirement>, Fault>;
}>;

// Reads resources one at a time and keeps only what the whole must agree on.
// `names` are the URLs of the scopes the file moves between.
export function surveyData(
  catalog: Catalog,
  names: ReadonlyArray<string>,
): DataSurvey {
  const ends = new Set(names.map(spelled));
  const types = new Map<string, TypeRef>();
  const authorities = new Set<string>();
  const wanted: Readonly<{
    owner: string;
    target: string;
    type?: DeclaredType;
  }>[] = [];

  function addReference(
    owner: string,
    value: JsonValue,
  ): Result<undefined, Fault> {
    const reference = resourceRefSchema.safeParse(value);
    if (!reference.success) return ok(undefined);
    const { scope, rev } = reference.data;
    const target = localTarget(reference.data);
    if (target === undefined)
      return typeof scope === "string" && ends.has(spelled(scope)) ?
          unsafe(`${owner} spells out the scope of a reference to ${scope}`)
        : ok(undefined);
    if (rev !== undefined)
      return unsafe(`${owner} pins ${target}, whose revisions stay behind`);
    wanted.push({ owner, target });
    return ok(undefined);
  }

  return {
    add: (resource) => {
      const { id, scope } = resource.id;
      if (scope !== undefined && scope !== null)
        return unsafe(`${id} names the scope it belongs to`);
      if (isReservedId(id)) return unsafe(`${id} is reserved for the service`);
      if (!isLive(resource)) return unsafe(`${id} is retired`);
      const { type, authority } = resource;
      types.set(id, {
        type,
        ...(authority === undefined ? {} : { authority }),
      });
      if (authority === undefined) return ok(undefined);
      const installed = installedTypeOf(catalog, resource);
      if (installed === undefined || installed.serviceOwned)
        return unsafe(`${id} is no data of an installed type`);
      authorities.add(authority);
      for (const value of declaredReferences(
        catalog,
        installed.schema,
        resource.body,
      )) {
        const added = addReference(id, value);
        if (!added.ok) return added;
      }
      for (const { target, to, relationship } of occurrencesOf(
        catalog,
        resource,
      )) {
        const local = localTarget(target);
        const wants = to ?? relationship?.target;
        if (local !== undefined && wants !== undefined)
          wanted.push({ owner: id, target: local, type: wants });
      }
      return ok(undefined);
    },
    finish: () => {
      for (const { owner, target, type: ancestor } of wanted) {
        const type = types.get(target);
        if (type === undefined)
          return unsafe(`${owner} refers to ${target}, which is not carried`);
        if (
          ancestor !== undefined &&
          !isSubtype({ types: catalog.types, type, ancestor })
        )
          return unsafe(`${owner} needs ${target} to be a ${ancestor.type}`);
      }
      return ok(closureOf(catalog, authorities));
    },
  };
}

// The packages some authorities name and every package those import.
function closureOf(
  { installations }: Catalog,
  authorities: ReadonlySet<string>,
): ReadonlyArray<DataRequirement> {
  const needed = new Set(authorities);
  const found: DataRequirement[] = [];
  for (const authority of needed) {
    const installation = requireDefined(
      installations.get(authority),
      `The package ${authority}`,
    );
    found.push(installation);
    for (const imported of Object.values(installation.imports))
      needed.add(imported);
  }
  return sorted(found);
}

const sorted = (
  requirements: ReadonlyArray<DataRequirement>,
): ReadonlyArray<DataRequirement> =>
  requirements.toSorted((left, right) =>
    compareCodeUnits(left.authority, right.authority),
  );

// Surveys a whole collection at once.
export function surveyed(
  catalog: Catalog,
  input: Readonly<{
    records: Iterable<Resource>;
    names: ReadonlyArray<string>;
  }>,
): Result<ReadonlyArray<DataRequirement>, Fault> {
  const survey = surveyData(catalog, input.names);
  for (const record of input.records) {
    const added = survey.add(record);
    if (!added.ok) return added;
  }
  return survey.finish();
}

// Whether this scope has installed exactly what a file says its records need.
export function checkRequirements(
  needed: ReadonlyArray<DataRequirement>,
  declared: ReadonlyArray<DataRequirement>,
): Result<undefined, Fault> {
  const stated = new Map(declared.map((item) => [item.authority, item]));
  for (const item of needed) {
    const { authority } = item;
    const same = stated.get(authority);
    if (same === undefined)
      return unsafe(`The file does not say that it needs ${authority}`);
    if (!sameJson(toJson(item) ?? null, toJson(same) ?? null))
      return unsafe(`${authority} is installed here from another definition`);
    stated.delete(authority);
  }
  const [extra] = stated.keys();
  return extra === undefined ?
      ok(undefined)
    : unsafe(`The records need no ${extra} as installed here`);
}
