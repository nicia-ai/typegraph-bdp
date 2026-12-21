import type {
  CallerProvenance,
  Fault,
  JsonValue,
  LiveResource,
  Metadata,
  Resource,
} from "../contracts.ts";
import type { Catalog } from "../domain/packages/catalog.ts";
import type { WriteAction } from "../domain/packages/descriptors.ts";
import type { Distribution } from "../domain/packages/distribution.ts";
import type { PackageExtension } from "../domain/packages/extension.ts";
import { assertNever, err, ok, type Result } from "../result.ts";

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
  // Every current resource, installed descriptors included, as a read shows it.
  resources: () => Promise<ReadonlyArray<LiveResource>>;
  // One resource or tombstone as it now stands.
  read: (id: string) => Promise<Resource | undefined>;
  // Core's writes, dispatched by type exactly as a Call of them is.
  create: (args: Metadata) => Promise<Settlement>;
  update: (args: Metadata) => Promise<Settlement>;
  delete: (args: Metadata) => Promise<Settlement>;
  // Core's update of a resource whose type, or an ancestor of it, belongs to
  // the package of the code that runs. It may set members only the service
  // writes, and runs no registered write: the caller enforces that type's rules.
  maintain: (args: Metadata) => Promise<Settlement>;
  // For an operation registered as a type's write: the generic write it stands
  // in for. It may set members only the service writes.
  proceed: (args: Metadata) => Promise<Settlement>;
}>;

export type Run = (context: OperationContext) => Promise<Settlement>;

export type Implementation = Readonly<{
  limits?: Metadata;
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
