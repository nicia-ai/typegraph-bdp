import type {
  Fault,
  JsonValue,
  LiveResource,
  Metadata,
} from "../../contracts.ts";
import type { DeclaredType } from "../../contracts/model.ts";
import type { Result } from "../../result.ts";
import type { ComputedView } from "../computed.ts";

// What a package's declarations leave to code or to its prose, supplied beside
// the distribution by whoever hosts it.

// Derives one property of a resource from the store as it now stands. It gets
// the stored state of the revision being served, which a pin may hold back.
// Nothing leaves an optional property out, for a resource that has none. A fault
// refuses the read, so a value that cannot be derived is never just missing.
export type ComputeProperty = (
  resource: LiveResource,
  view: ComputedView,
) => Result<JsonValue | undefined, Fault>;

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

// A rule every stored resource of a type keeps, whatever path wrote it. It is
// checked over the store a transaction or an import would leave.
export type Invariant = (
  resource: LiveResource,
  view: ComputedView,
) => Fault | undefined;

// Whether a resource is retired with what one of its properties names.
export type RetiresWith = (
  link: Readonly<{ property: string; target: LiveResource }>,
) => boolean;

// The body a current-state backup leaves here for a resource of a type, or why
// it cannot replace what is stored now.
export type Restore = (
  body: Metadata,
  into: Readonly<{ current: LiveResource | undefined; at: string }>,
) => Result<Metadata, Fault>;

export type PackageExtension = Readonly<{
  computed?: ComputedProperties;
  // By bead type. A refinement keeps its ancestors' invariants as well.
  invariants?: Readonly<Record<string, Invariant>>;
  // By bead type, which links take their owner along when their target is
  // retired. A refinement follows its ancestors' links as well.
  retiresWith?: Readonly<Record<string, RetiresWith>>;
  // By bead type. A refinement is restored by its ancestors' rules as well.
  restores?: Readonly<Record<string, Restore>>;
  relationshipTags?: RelationshipTags;
}>;

export type ResolvedTags = ReadonlyMap<string, DeclaredType>;
