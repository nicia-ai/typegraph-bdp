import {
  type Fault,
  isLive,
  type JsonValue,
  type LiveResource,
  type Resource,
} from "../contracts.ts";
import type { TypeRef } from "../contracts/model.ts";
import { ok, type Result } from "../result.ts";
import { isJsonObject } from "./json.ts";
import { type Catalog } from "./packages/catalog.ts";
import { isSubtype } from "./packages/descriptors.ts";
import type { ComputeProperty } from "./packages/extension.ts";
import {
  installedTypeOf,
  localTarget,
  type Occurrence,
  occurrencesOf,
} from "./references.ts";

// The properties a read derives from the store around a resource. None is
// stored: each is worked out from one snapshot when a representation is served.

// Each identity's place in the order identities were created.
export type Origins = ReadonlyMap<string, number>;

type Referral = Readonly<{
  owner: LiveResource;
  occurrence: Occurrence;
}>;

// The current store as one read sees it, in its stored state.
export type ComputedView = Readonly<{
  catalog: Catalog;
  // The time the whole read is evaluated at.
  now: string;
  // Every current resource, in the order their identities were created.
  resources: ReadonlyArray<LiveResource>;
  resource: (id: string) => LiveResource | undefined;
  // Every stored reference to an identity, in the order its owners were created.
  referrals: (id: string) => ReadonlyArray<Referral>;
}>;

export function openView(
  input: Readonly<{
    catalog: Catalog;
    now: string;
    resources: ReadonlyArray<LiveResource>;
    origins: Origins;
  }>,
): ComputedView {
  const { catalog, now, resources, origins } = input;
  const byId = new Map(
    resources.map((resource) => [resource.id.id, resource] as const),
  );
  const orderOf = ({ id }: LiveResource): number => origins.get(id.id) ?? 0;
  const incoming = new Map<string, Referral[]>();
  const created = resources.toSorted(
    (left, right) => orderOf(left) - orderOf(right),
  );
  for (const owner of created)
    for (const occurrence of occurrencesOf(catalog, owner)) {
      const target = localTarget(occurrence.target);
      if (target === undefined) continue;
      const known = incoming.get(target);
      if (known === undefined) incoming.set(target, [{ owner, occurrence }]);
      else known.push({ owner, occurrence });
    }
  return {
    catalog,
    now,
    resources: created,
    resource: (id) => byId.get(id),
    referrals: (id) => incoming.get(id) ?? [],
  };
}

// Whether serving a resource needs the store around it.
export const isComputed = (catalog: Catalog, resource: Resource): boolean =>
  isLive(resource) &&
  (installedTypeOf(catalog, resource)?.computed.size ?? 0) > 0;

// The resource as a read shows it.
export function withComputed<R extends Resource>(
  view: ComputedView,
  resource: R,
): Result<R, Fault> {
  const { catalog } = view;
  const type = installedTypeOf(catalog, resource);
  if (type === undefined || !isLive(resource)) return ok(resource);
  const values: [string, JsonValue][] = [];
  for (const [name, compute] of type.computed) {
    const value = compute(resource, view);
    if (!value.ok) return value;
    if (value.value !== undefined) values.push([name, value.value]);
  }
  return ok({
    ...resource,
    body: {
      ...(isJsonObject(resource.body) ? resource.body : {}),
      ...Object.fromEntries(values),
    },
  });
}

export const isInstance = (
  { catalog }: Pick<ComputedView, "catalog">,
  { type, authority }: Pick<Resource, "type" | "authority">,
  ancestor: TypeRef,
): boolean =>
  authority !== undefined &&
  isSubtype({ types: catalog.types, type: { type, authority }, ancestor });

export const refTo = (id: string): JsonValue => ({ id });

// The resources of a type whose stored property names this one.
export function ownersOf(
  input: Readonly<{
    view: ComputedView;
    id: string;
    type: TypeRef;
    property: string;
  }>,
): ReadonlyArray<LiveResource> {
  const { view, id, type, property } = input;
  return view
    .referrals(id)
    .filter(
      ({ owner, occurrence }) =>
        occurrence.path === property && isInstance(view, owner, type),
    )
    .map(({ owner }) => owner);
}

export const refsTo = (resources: ReadonlyArray<LiveResource>): JsonValue => [
  ...new Map(
    resources.map(({ id }) => [id.id, refTo(id.id)] as const),
  ).values(),
];

// The inverse of a stored reference property.
export const inverseOf =
  (type: TypeRef, property: string): ComputeProperty =>
  (resource, view) =>
    ok(refsTo(ownersOf({ view, id: resource.id.id, type, property })));
