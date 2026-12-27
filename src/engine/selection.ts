import {
  isLive,
  type JsonValue,
  type Metadata,
  type Resource,
  type ResourceRef,
  type Selector,
} from "../contracts.ts";
import { toJsonObject } from "../domain/json.ts";
import type { Catalog } from "../domain/packages/catalog.ts";
import { installedTypeOf, replaceReferences } from "../domain/references.ts";
import { projectResource } from "../domain/selector.ts";

// What a selector leaves of one whole representation: named references expanded
// in place first, then the requested locations.

// A resource as its caller reads it: current, or at a pin.
type Reader = (id: string, rev?: string) => Promise<Resource | undefined>;

export async function selectResource(
  input: Readonly<{
    catalog: Catalog;
    resource: Resource;
    selector: Selector | undefined;
    read: Reader;
  }>,
): Promise<Metadata> {
  const { resource, selector } = input;
  const whole = toJsonObject(resource);
  if (selector === undefined) return whole;
  const { expand = [] } = selector;
  return projectResource(
    expand.length === 0 ? whole : await expanded(input, whole, expand),
    selector,
  );
}

const keyOf = ({ id, rev }: ResourceRef): string => JSON.stringify([id, rev]);

// A reference whose target cannot be read stays as it is.
async function expanded(
  input: Readonly<{ catalog: Catalog; resource: Resource; read: Reader }>,
  representation: Metadata,
  properties: ReadonlyArray<string>,
): Promise<Metadata> {
  const { catalog, resource, read } = input;
  const type = installedTypeOf(catalog, resource);
  if (type === undefined || !isLive(resource)) return representation;
  const wanted = new Map<string, ResourceRef>();
  const place = { catalog, representation, type, properties };
  replaceReferences({
    ...place,
    replace: (reference) => {
      wanted.set(keyOf(reference), reference);
      return undefined;
    },
  });
  const found = new Map<string, JsonValue>();
  for (const [key, { id, rev }] of wanted) {
    const target = await read(id, rev);
    if (target !== undefined && (rev !== undefined || isLive(target)))
      found.set(key, toJsonObject(target));
  }
  return replaceReferences({
    ...place,
    replace: (reference) => found.get(keyOf(reference)),
  });
}
