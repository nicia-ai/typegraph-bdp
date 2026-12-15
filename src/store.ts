import type {
  ChangeEvent,
  Fault,
  Filter,
  IdempotencyKey,
  JsonPatch,
  Metadata,
  PageCursor,
  PageLimit,
  ProvenanceInput,
  RequestedId,
  Resource,
  ResourceId,
  Revision,
  WritableResource,
} from "./contracts.ts";
import type { IntrinsicDescriptors } from "./domain/intrinsic-lifecycle.ts";
import type { Result } from "./result.ts";

// The provider port: every operation of a versioned store. The types after it
// are its vocabulary, writes first.
export type BdpStore = Readonly<{
  configureIntrinsics?: (descriptors: IntrinsicDescriptors) => Promise<void>;
  get: (
    input: Readonly<{ id: ResourceId; revision?: Revision }>,
  ) => Promise<Result<Resource, Fault>>;
  enumerate: (
    input: SnapshotRequest & Readonly<{ where?: Filter }>,
  ) => Promise<Result<SnapshotPage<Resource>, Fault>>;
  revisions: (
    input: SnapshotRequest & Readonly<{ id: ResourceId }>,
  ) => Promise<Result<SnapshotPage<Resource>, Fault>>;
  changes: (input: ChangeRequest) => Promise<Result<ChangeBatch, Fault>>;
  create: (
    input: Readonly<{
      resource: WritableResource;
      requestedId?: RequestedId;
      context: CreateContext;
    }>,
  ) => Promise<Result<WriteOutcome, Fault>>;
  put: (
    input: Readonly<{
      id: ResourceId;
      resource: WritableResource;
      guards: PutGuards;
      context: WriteContext;
    }>,
  ) => Promise<Result<WriteOutcome, Fault>>;
  patch: (
    input: Readonly<{
      id: ResourceId;
      patch: JsonPatch;
      guards: WriteGuards;
      context: WriteContext;
    }>,
  ) => Promise<Result<WriteOutcome, Fault>>;
  delete: (
    input: Readonly<{
      id: ResourceId;
      guards: WriteGuards;
      context: WriteContext;
      mode?: DeleteMode;
    }>,
  ) => Promise<Result<DeleteOutcome, Fault>>;
}>;

// A scope that mints no revisions serves only current state. Its `get` takes no
// pin, so it cannot pose as a versioned store, and it has none of the history,
// changefeed, or write primitives a versioned store offers.
export type UnversionedStore = Readonly<
  {
    get: (
      input: Readonly<{ id: ResourceId; revision?: never }>,
    ) => Promise<Result<Resource, Fault>>;
    enumerate?: BdpStore["enumerate"];
  } & Partial<Record<Exclude<keyof BdpStore, "get" | "enumerate">, never>>
>;

export type WriteContext = Readonly<{
  cause?: string;
  provenance?: ProvenanceInput;
  metadata?: Metadata;
}>;

// Only a create can be replayed, so only its context carries a replay key.
export type CreateContext = WriteContext &
  Readonly<{ idempotencyKey?: IdempotencyKey }>;

export type ExpectRevision = Readonly<{ kind: "revision"; revision: Revision }>;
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

// What a versioned write leaves current.
export type WrittenRef = Readonly<{ id: string; rev: string }>;
export type WriteOutcome =
  | Readonly<{ kind: "committed"; ref: WrittenRef; transaction: string }>
  // A replayed create, or a write equal to the current state, commits nothing.
  | Readonly<{ kind: "unchanged"; ref: WrittenRef }>;
// Deleting a retired resource is unchanged, and its ref names the tombstone.
export type DeleteOutcome = WriteOutcome | Readonly<{ kind: "dry-run" }>;

// A snapshot read pages one cut of the scope, and only its last page lacks a
// cursor. A read without `after` takes a new cut.
export type SnapshotRequest = Readonly<{
  after?: PageCursor;
  limit: PageLimit;
}>;
export type SnapshotPage<T> = Readonly<{
  items: ReadonlyArray<T>;
  cursor?: PageCursor;
}>;

// A change log read returns the events after an ordinal, oldest first, up to
// `limit` of them and none past `through`. Its `head` is the bound it read to:
// `through` when given, otherwise the latest ordinal committed when it read.
export type ChangeRequest = Readonly<{
  after: number;
  limit: PageLimit;
  through?: number;
}>;
export type ChangeBatch = Readonly<{
  items: ReadonlyArray<ChangeEvent>;
  head: number;
}>;
