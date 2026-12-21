import type { Fault, JsonValue, LiveResource } from "../../contracts.ts";
import type { TypeRef } from "../../contracts/model.ts";
import type { Result } from "../../result.ts";
import type { ComputedView } from "../computed.ts";

// What a package's declarations leave to code or to its prose, supplied beside
// the distribution by whoever hosts it.

// Derives one property of a resource from the store as it now stands. It gets
// the stored state of the revision being served, which a pin may hold back. A
// fault refuses the read, so a value that cannot be derived is never omitted.
export type ComputeProperty = (
  resource: LiveResource,
  view: ComputedView,
) => Result<JsonValue, Fault>;

// The computed properties a bead type declares, by its member name and theirs.
// A refinement inherits them unless it supplies its own.
export type ComputedProperties = Readonly<
  Record<string, Readonly<Record<string, ComputeProperty>>>
>;

// The tag a stored link of an abstract relationship carries, and the concrete
// relationship each spelling selects, by the abstract member's name.
export type RelationshipTags = Readonly<
  Record<string, Readonly<Record<string, string>>>
>;
export const RELATIONSHIP_TAG = "kind";

export type PackageExtension = Readonly<{
  computed?: ComputedProperties;
  relationshipTags?: RelationshipTags;
}>;

export type ResolvedTags = ReadonlyMap<string, TypeRef>;
