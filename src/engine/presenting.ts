import type { Fault, LiveResource, Resource } from "../contracts.ts";
import {
  type ComputedView,
  isComputed,
  openView,
  type Origin,
  withComputed,
} from "../domain/computed.ts";
import type { Catalog } from "../domain/packages/catalog.ts";
import { withLinkSources } from "../domain/references.ts";
import { AppError } from "../errors.ts";
import { ok, type Result } from "../result.ts";

// Shows stored resources as one read serves them. The store around them is
// loaded once, and only when a resource declares something to compute from it.

// The keys of the types one read is about.
export type TypeKeys = ReadonlySet<string>;

export type SnapshotReader = Readonly<{
  // Every current resource, or at least those of the named types.
  live: (types?: TypeKeys) => Promise<ReadonlyArray<LiveResource>>;
  origins: () => Promise<ReadonlyMap<string, Origin>>;
}>;

export type Presenter = <R extends Resource>(
  resource: R,
) => Promise<Result<R, Fault>>;

export type Viewer = () => Promise<ComputedView>;

export function viewerOf(
  input: Readonly<{ catalog: Catalog; now: string; reader: SnapshotReader }>,
): Viewer {
  const { catalog, now, reader } = input;
  let view: ComputedView | undefined;
  return async () => {
    view ??= openView({
      catalog,
      now,
      resources: await reader.live(),
      origins: await reader.origins(),
    });
    return view;
  };
}

export const presenterOf =
  (catalog: Catalog, viewer: Viewer): Presenter =>
  async (resource) =>
    isComputed(catalog, resource) ?
      withComputed(await viewer(), resource)
    : ok(withLinkSources(catalog, resource));

// A resource of a store whose graph was checked when it was written, where
// nothing a computed property needs can be missing.
export async function presentCurrent<R extends Resource>(
  present: Presenter,
  resource: R,
): Promise<R> {
  const shown = await present(resource);
  if (shown.ok) return shown.value;
  throw new AppError(
    "internal",
    `${resource.id.id} cannot be computed: ${shown.error.detail ?? shown.error.code}`,
  );
}

export async function presentEach<R extends Resource>(
  present: Presenter,
  resources: ReadonlyArray<R>,
): Promise<Result<ReadonlyArray<R>, Fault>> {
  const shown: R[] = [];
  for (const resource of resources) {
    const presented = await present(resource);
    if (!presented.ok) return presented;
    shown.push(presented.value);
  }
  return ok(shown);
}
