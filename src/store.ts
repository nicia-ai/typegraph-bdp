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
  DataRequirement,
  Epoch,
  ImportPolicy,
  ImportReport,
} from "./contracts/transfer.ts";
import type { Backup, ExportMode } from "./domain/backup.ts";
import type { SegmentReply } from "./domain/import-transfer.ts";
import type { Catalog } from "./domain/packages/catalog.ts";
import type { ListWindow } from "./domain/sort.ts";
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
  get: (
    input: Readonly<{ id: ResourceId; revision?: Revision }>,
  ) => Promise<Result<Resource, Fault>>;
  // Every current resource in UTF-8 byte order of ID, or the window of them asked
  // for, or the same answer again as the moment `at` names gave it.
  list: (input: ListInput) => Promise<Result<Listing, Fault>>;
  // Present where a read can pin a revision.
  revisions?: (
    input: Readonly<{ id: ResourceId; after?: PageCursor; limit: PageLimit }>,
  ) => Promise<Result<RevisionPage, Fault>>;
  changes?: ChangeLog;
  call?: CallEngine;
  export?: (input: ExportRequest) => Promise<Result<ExportSegment, Fault>>;
  import?: (input: ImportRequest) => Promise<Result<ImportReport, Fault>>;
  // Takes one request of a segmented import. Every retry of it is given the
  // same reply.
  importSegment?: (
    input: ImportSegment,
  ) => Promise<Result<SegmentReply, Fault>>;
}>;

export type ListInput = ListWindow &
  Readonly<{
    // Whether the installed descriptors and all else under `sys/` are included.
    includeSystem: boolean;
    at?: string;
  }>;
export type Listing = Readonly<{
  items: ReadonlyArray<LiveResource>;
  // Names the moment it was read at. A scope without one keeps no past state to
  // answer from again.
  at?: string;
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
  // latest ordinal committed. `epoch` names the log all of them are in.
  read: (
    input: Readonly<{ after: number; limit: PageLimit; through?: number }>,
  ) => Promise<ChangeBatch>;
  // Settles once the log may have grown, or when aborted.
  next: (signal: AbortSignal) => Promise<void>;
}>;
export type ChangeBatch = Readonly<{
  epoch: Epoch;
  items: ReadonlyArray<ChangeEvent>;
  head: number;
}>;

export type CallEngine = Readonly<{
  // The contract a request is read and answered under: the one its key was
  // accepted under, or the installed operation's. A fault names neither.
  contract: (
    input: Readonly<{ operation: ResourceId; key?: string | undefined }>,
  ) => Promise<Result<CallContract, Fault>>;
  // Refuses with a fault before dispatch, or replies. A contract that does not
  // offer `format` refuses it before anything runs.
  call: (
    input: Readonly<{
      // The URL the scope is served at, which a reference to it may spell out.
      home?: string;
      operation: ResourceId;
      request: CallRequest;
      format: TransferFormat;
    }>,
  ) => Promise<Result<CallResult, Fault>>;
  // The reply a key earned from the request with this fingerprint, without
  // running anything. A scope that saves no reply honors no key.
  saved?: (
    input: Readonly<{ key: IdempotencyKey; fingerprint: string }>,
  ) => Promise<Result<CallResult, Fault>>;
}>;
export type CallResult = Readonly<{
  reply: Reply;
  contract: CallContract;
}>;

// A whole backup, or one segment of at most `limit` records continuing the cut
// its cursor names.
export type ExportRequest = Readonly<{
  mode: ExportMode;
  // The URL the scope is served at, which no record of a data-only file names.
  home?: string;
  limit?: number;
  after?: PageCursor;
}>;
export type ExportSegment = Readonly<{
  // Present only at the start of the file.
  opening?: Readonly<{
    cursor: string;
    changes?: Readonly<{ epoch: Epoch; ordinal: number }>;
    // What a file of data alone needs installed where it goes.
    requirements?: ReadonlyArray<DataRequirement>;
  }>;
  records: AsyncIterable<ReadonlyArray<Resource>>;
  // Known once `records` is exhausted: where the next segment starts, or the
  // count that closes the file.
  closing: () => Readonly<{ next: PageCursor }> | Readonly<{ count: number }>;
}>;

export type ImportRequest = Backup &
  Readonly<{ home?: string; dryRun: boolean; conflict: ImportPolicy }>;

export type ImportSegment = Readonly<{
  // The step this request answers: the first by the sender's own key, or the
  // one an earlier reply named.
  at:
    | Readonly<{
        kind: "first";
        key: IdempotencyKey;
        options: Pick<ImportRequest, "dryRun" | "conflict">;
      }>
    | Readonly<{ kind: "next"; step: string }>;
  // Whole lines of the file, exactly as they were sent.
  text: string;
  home?: string;
  // Stands for the caller, the contract and the service metadata, which every
  // request of one import shares.
  context: string;
}>;
