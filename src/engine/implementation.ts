import type {
  CallerProvenance,
  Fault,
  JsonValue,
  LiveResource,
  Metadata,
  Resource,
  ResourceRef,
} from "../contracts.ts";
import type { ComputedView } from "../domain/computed.ts";
import type { Catalog } from "../domain/packages/catalog.ts";
import type { WriteAction } from "../domain/packages/descriptors.ts";
import type { Distribution } from "../domain/packages/distribution.ts";
import type { PackageExtension } from "../domain/packages/extension.ts";
import { assertNever, err, ok, type Result } from "../result.ts";
import type { TypeKeys } from "./presenting.ts";

// What carries out an installed operation. Every implementation runs inside
// the one transaction of its Call, over a view that includes what the Call has
// already staged.

export type Settlement =
  | Readonly<{ kind: "success"; value: JsonValue }>
  // A refusal the operation's own signature declares.
  | Readonly<{ kind: "failure"; error: JsonValue }>
  | Readonly<{ kind: "fault"; fault: Fault }>
  | Readonly<{ kind: "canceled"; reason?: string }>;

export type OperationContext = Readonly<{
  catalog: Catalog;
  // The time this Call commits at, and what its caller asserts about itself.
  at: string;
  provenance: CallerProvenance | undefined;
  // The store as stored: current resources, what refers to them and when each
  // was created. A write stages a new one, so an operation asks again after it.
  view: () => Promise<ComputedView>;
  // Every current resource, installed descriptors included, as a read shows it.
  // An operation that names the types it is about may still be given others.
  resources: (types?: TypeKeys) => Promise<ReadonlyArray<LiveResource>>;
  // One resource or tombstone as it now stands, or at a revision it once had.
  read: (id: string, rev?: string) => Promise<Resource | undefined>;
  // The owners whose bodies may refer to an identity.
  referrers: (id: string) => Promise<ReadonlyArray<string>>;
  // Core's writes, dispatched by type exactly as a Call of them is.
  create: (args: Metadata) => Promise<Settlement>;
  update: (args: Metadata) => Promise<Settlement>;
  delete: (args: Metadata) => Promise<Settlement>;
  // One of those writes checked as they are, then left to the scope's reviewers
  // instead of made. Succeeds with what waits for them.
  propose: (action: WriteAction, args: Metadata) => Promise<Settlement>;
  // Core's update of a resource whose type, or an ancestor of it, belongs to
  // the package of the code that runs. It may set members only the service
  // writes, and runs no registered write: the caller enforces that type's rules.
  // A replacement is the whole body, so a member left out is gone. `recorded`
  // joins the provenance of the revision it mints.
  maintain: (args: Metadata, recorded?: Metadata) => Promise<Settlement>;
  // For an operation registered as a type's write: the generic write it stands
  // in for. It may set members only the service writes.
  proceed: (args: Metadata) => Promise<Settlement>;
  // The same write leaving exactly this body, for the package that owns the
  // type. A member left out is gone, even one only the service writes.
  complete: (body: Metadata) => Promise<Settlement>;
  // For such an operation: the write as it stands before anything completes it.
  planned: Planned | undefined;
}>;

export type Planned = Readonly<{
  arguments: Metadata;
  // The live resource an update edits.
  current: LiveResource | undefined;
  // The body the write would leave.
  body: JsonValue | undefined;
}>;

export type Run = (context: OperationContext) => Promise<Settlement>;

export type Implementation = Readonly<{
  limits?: Metadata;
  // The resource a Call has to find before it is dispatched. Its arguments
  // have passed `prepare`.
  target?: (args: Metadata) => ResourceRef | undefined;
  // Checks arguments that already satisfy the signature, before dispatch.
  prepare: (
    input: Readonly<{ arguments: Metadata; catalog: Catalog }>,
  ) => Result<Run, Fault>;
}>;

// Code that carries out a type's Core writes where the type registers no
// operation for them. It runs like a registered one and ends in `proceed`.
export type TypeWrites = Readonly<
  Record<string, Readonly<Partial<Record<WriteAction, Implementation>>>>
>;

// A package a scope installs beside Set 1, with what carries out each of its
// operations by member name, what computes its computed properties, and what
// completes the generic writes of its types.
export type HostPackage = PackageExtension &
  Readonly<{
    distribution: Distribution;
    operations: Readonly<Record<string, Implementation>>;
    writes?: TypeWrites;
    // The complete Markdown document that defines the package.
    document?: string;
  }>;

export const succeed = (value: JsonValue): Settlement => ({
  kind: "success",
  value,
});
export const faulted = (fault: Fault): Settlement => ({ kind: "fault", fault });

export const settle = (result: Result<JsonValue, Fault>): Settlement =>
  result.ok ? succeed(result.value) : faulted(result.error);

// The value an inner write produced, or the settlement that ends the outer one.
export function valueOf(settlement: Settlement): Result<JsonValue, Settlement> {
  switch (settlement.kind) {
    case "success":
      return ok(settlement.value);
    case "failure":
    case "fault":
    case "canceled":
      return err(settlement);
    default:
      return assertNever(settlement);
  }
}
