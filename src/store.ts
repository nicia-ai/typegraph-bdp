import type {
  Fault,
  LiveResource,
  Metadata,
  PageCursor,
  PageLimit,
  Resource,
  ResourceId,
  Revision,
} from "./contracts.ts";
import type { CallRequest, IdempotencyKey, Reply } from "./contracts/calls.ts";
import type { TransferFormat } from "./contracts/model.ts";
import type {
  ChangeEvent,
  ImportPolicy,
  ImportReport,
} from "./contracts/transfer.ts";
import type { Catalog } from "./domain/packages/catalog.ts";
import type { CallContract } from "./engine/call.ts";
import type { Result } from "./result.ts";

// What the HTTP face needs of a scope. Every scope serves its installed
// descriptors, its capabilities and one resource at a time. Each further member
// is an optional intrinsic, present exactly when the capabilities offer it.
export type BdpStore = Readonly<{
  catalog: Catalog;
  // The record `GET /-/capabilities` serves, which says which of these
  // members exist.
  capabilities: Metadata;
  // The installed types, operations and packages.
  descriptors: ReadonlyArray<LiveResource>;
  // A stable identity for this dataset wherever it is served.
  scope?: string;
  // Whether a read can pin a revision.
  revisionModel: "versioned" | "unversioned";
  get: (
    input: Readonly<{ id: ResourceId; revision?: Revision }>,
  ) => Promise<Result<Resource, Fault>>;
  // Current resources after an ID in UTF-8 byte order, descriptors included.
  // Fewer than `limit` means none are left.
  list?: (
    input: Readonly<{ after?: string; limit: PageLimit }>,
  ) => Promise<ReadonlyArray<LiveResource>>;
  revisions?: (
    input: Readonly<{ id: ResourceId; after?: PageCursor; limit: PageLimit }>,
  ) => Promise<Result<RevisionPage, Fault>>;
  changes?: ChangeLog;
  call?: CallEngine;
  export?: (input: ExportRequest) => Promise<Result<ExportSegment, Fault>>;
  import?: (input: ImportRequest) => Promise<Result<ImportReport, Fault>>;
}>;

// One window of the history fixed when its first one was read. Only the last
// window lacks a cursor.
export type RevisionPage = Readonly<{
  items: ReadonlyArray<Resource>;
  cursor?: PageCursor;
}>;

export type ChangeLog = Readonly<{
  // The events after an ordinal, oldest first, up to `limit` of them and none
  // past `through`. `head` is the bound read to: `through` when given, else the
  // latest ordinal committed.
  read: (
    input: Readonly<{ after: number; limit: PageLimit; through?: number }>,
  ) => Promise<ChangeBatch>;
  // Settles once the log may have grown, or when aborted.
  next: (signal: AbortSignal) => Promise<void>;
}>;
export type ChangeBatch = Readonly<{
  items: ReadonlyArray<ChangeEvent>;
  head: number;
}>;

export type CallEngine = Readonly<{
  // The contract a request is read and answered under: the one its key was
  // accepted under, or the installed operation's. A fault names neither.
  contract: (
    input: Readonly<{ operation: ResourceId; key: string | undefined }>,
  ) => Promise<Result<CallContract, Fault>>;
  // Refuses with a fault before dispatch, or replies. `negotiate` picks the
  // delivery format once the contract is known and before anything runs.
  call: (
    input: Readonly<{
      operation: ResourceId;
      request: CallRequest;
      negotiate: (
        formats: ReadonlyArray<TransferFormat>,
      ) => Result<TransferFormat, Fault>;
    }>,
  ) => Promise<Result<CallResult, Fault>>;
  // The reply a key earned from the request with this fingerprint, without
  // running anything. A scope that saves no reply honors no key.
  saved?: (
    input: Readonly<{ key: IdempotencyKey; fingerprint: string }>,
  ) => Promise<Result<Omit<CallResult, "format">, Fault>>;
}>;
export type CallResult = Readonly<{
  reply: Reply;
  contract: CallContract;
  format: TransferFormat;
}>;

// A whole backup, or one segment of at most `limit` records continuing the cut
// its cursor names.
export type ExportRequest = Readonly<{
  history: boolean;
  limit?: number;
  after?: PageCursor;
}>;
export type ExportSegment = Readonly<{
  // Present only at the start of the file.
  opening?: Readonly<{ cursor: string; changeOrdinal?: number }>;
  records: AsyncIterable<ReadonlyArray<Resource>>;
  // Known once `records` is exhausted: where the next segment starts, or the
  // count that closes the file.
  closing: () => Readonly<{ next: PageCursor }> | Readonly<{ count: number }>;
}>;

export type ImportRequest = Readonly<{
  history: boolean;
  records: ReadonlyArray<Resource>;
  dryRun: boolean;
  conflict: ImportPolicy;
}>;
