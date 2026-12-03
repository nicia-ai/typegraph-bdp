import type {
  ChangeEvent,
  DeleteResult,
  Fault,
  Filter,
  JsonPatch,
  Metadata,
  ProvenanceInput,
  RequestedId,
  Resource,
  ResourceId,
  ResourceRef,
  WritableResource,
} from "./contracts.ts";
import type { Result } from "./result.ts";

export type WriteContext = Readonly<{
  cause?: string;
  provenance?: ProvenanceInput;
  metadata?: Metadata;
}>;

// Only a create can be replayed, so only its context carries a replay key.
export type CreateContext = WriteContext &
  Readonly<{ idempotencyKey?: string }>;

export type ExpectRevision = Readonly<{ kind: "revision"; revision: string }>;
export type ExpectAbsent = Readonly<{ kind: "absent" }>;

export type WriteGuards = Readonly<{
  expect?: ExpectRevision;
  precondition?: Filter;
}>;

// Only a put can claim an absent identity.
export type PutGuards = Readonly<{
  expect?: ExpectRevision | ExpectAbsent;
  precondition?: Filter;
}>;

export type DeleteMode = "commit" | "dry-run";

export type PageRequest = Readonly<{ after?: string; limit?: number }>;
export type Page<T> = Readonly<{
  items: ReadonlyArray<T>;
  cursor?: string;
  head?: boolean;
}>;
export type Mutation<T> = Readonly<{ value: T; transaction?: string }>;

export type BdpStore = Readonly<{
  configureIntrinsics?: (resources: ReadonlyArray<Resource>) => Promise<void>;
  get: (
    input: Readonly<{ id: ResourceId; revision?: string }>,
  ) => Promise<Result<Resource, Fault>>;
  list: (
    input: PageRequest & Readonly<{ where?: Filter }>,
  ) => Promise<Result<Page<Resource>, Fault>>;
  revisions: (
    input: PageRequest & Readonly<{ id: ResourceId }>,
  ) => Promise<Result<Page<Resource>, Fault>>;
  pull: (
    input: PageRequest & Readonly<{ from?: number }>,
  ) => Promise<Result<Page<ChangeEvent>, Fault>>;
  create: (
    input: Readonly<{
      resource: WritableResource;
      requestedId?: RequestedId;
      context: CreateContext;
    }>,
  ) => Promise<Result<Mutation<ResourceRef>, Fault>>;
  put: (
    input: Readonly<{
      id: ResourceId;
      resource: WritableResource;
      guards: PutGuards;
      context: WriteContext;
    }>,
  ) => Promise<Result<Mutation<ResourceRef>, Fault>>;
  patch: (
    input: Readonly<{
      id: ResourceId;
      patch: JsonPatch;
      guards: WriteGuards;
      context: WriteContext;
    }>,
  ) => Promise<Result<Mutation<ResourceRef>, Fault>>;
  delete: (
    input: Readonly<{
      id: ResourceId;
      guards: WriteGuards;
      context: WriteContext;
      mode?: DeleteMode;
    }>,
  ) => Promise<Result<Mutation<DeleteResult>, Fault>>;
}>;
