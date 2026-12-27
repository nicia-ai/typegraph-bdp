import {
  asNodeId,
  defineGraph,
  defineNode,
  type TransactionContext,
} from "@nicia-ai/typegraph";
import { defineNodeIndex } from "@nicia-ai/typegraph/indexes";
import { z } from "zod";

import { epochSchema } from "./contracts/transfer.ts";

// The persisted BDP graph. It names no storage engine, so any TypeGraph backend can hold a scope.

const ordinal = z.int().positive();

// The ordinal past every other, held by a revision nothing has superseded.
export const NOT_SUPERSEDED = Number.MAX_SAFE_INTEGER;

// One immutable revision, with the facts of the commit that stored it. Its
// ordinal is its event's position in the scope log.
export const revisionProps = z
  .strictObject({
    resourceId: z.string(),
    revision: z.string(),
    ordinal,
    // The ordinal of the first revision of the same resource.
    origin: ordinal,
    // The ordinal of the next revision of the same resource.
    supersededAt: ordinal,
    change: z.enum(["created", "updated", "deleted"]),
    representation: z.string(),
    transaction: z.string(),
    lastInTransaction: z.boolean(),
    at: z.string(),
    // The Call that committed it, as event correlation.
    correlation: z.string(),
  })
  .readonly();
export type RevisionRow = z.infer<typeof revisionProps>;
export const Revision = defineNode("BdpRevision", {
  schema: revisionProps.unwrap(),
});

// That an owner's current body references a local identity, once per pair. The
// body itself says where and how.
const referenceProps = z
  .strictObject({ ownerId: z.string(), targetId: z.string() })
  .readonly();
export const Reference = defineNode("BdpReference", {
  schema: referenceProps.unwrap(),
});

// The opening or closing event of an unsafe Call.
export const frameProps = z
  .strictObject({ ordinal, event: z.string() })
  .readonly();
export const Frame = defineNode("BdpCallFrame", {
  schema: frameProps.unwrap(),
});

// What an accepted idempotency key is bound to. The reply is kept in parts, so
// no row outgrows an engine's limit.
export const replayProps = z
  .strictObject({
    fingerprint: z.string(),
    contract: z.string(),
    parts: z.int().positive(),
    acceptedAt: z.int().nonnegative(),
  })
  .readonly();
export const Replay = defineNode("BdpReplay", {
  schema: replayProps.unwrap(),
});
export const replayPartProps = z.strictObject({ text: z.string() }).readonly();
export const ReplayPart = defineNode("BdpReplayPart", {
  schema: replayPartProps.unwrap(),
});

// Where saved replies are kept, for this graph and for any other whose scope is
// to honor idempotency keys.
export const replayNodes = {
  BdpReplay: { type: Replay },
  BdpReplayPart: { type: ReplayPart },
} as const;
export const replayIndexes = [
  defineNodeIndex(Replay, {
    name: "bdp_replay_accepted",
    fields: ["acceptedAt"],
  }),
] as const;

// One step of a segmented import, by the address its request is sent to.
export const importStepProps = z
  .strictObject({ state: z.string(), expiresAt: z.int().nonnegative() })
  .readonly();
export const ImportStepNode = defineNode("BdpImportStep", {
  schema: importStepProps.unwrap(),
});
// What an unfinished segmented import has received, in parts no row outgrows.
export const importPartProps = z
  .strictObject({
    transfer: z.string(),
    position: z.int().nonnegative(),
    index: z.int().nonnegative(),
    text: z.string(),
  })
  .readonly();
export const ImportPart = defineNode("BdpImportPart", {
  schema: importPartProps.unwrap(),
});

// Every descriptor revision this scope has ever served, so a pin outlives the
// package that installed it.
export const descriptorProps = z
  .strictObject({
    resourceId: z.string(),
    sequence: z.int().positive(),
    representation: z.string(),
  })
  .readonly();
export const ArchivedDescriptor = defineNode("BdpDescriptor", {
  schema: descriptorProps.unwrap(),
});

export const stateProps = z
  .strictObject({
    // Signs the cursors this scope mints.
    key: z.uuid(),
    // Names this dataset wherever it is served.
    scope: z.uuid(),
    // Names this one unbroken run of the log.
    epoch: epochSchema,
    ordinal: z.int().nonnegative(),
    // The digest of the packages installed when the scope was last opened.
    catalog: z.string(),
    // What each authority this scope ever installed defined, as JSON.
    definitions: z.string(),
  })
  .readonly();
export type ScopeState = z.infer<typeof stateProps>;
const State = defineNode("BdpScopeState", {
  schema: stateProps.unwrap(),
});

export const graph = defineGraph({
  id: "bdp",
  nodes: {
    // A commit writes its events at the ordinals after the scope's, so a second
    // revision at one ordinal means two writers read the same scope state.
    BdpRevision: {
      type: Revision,
      unique: [
        {
          name: "bdp_revision_ordinal_unique",
          fields: ["ordinal"],
          scope: "kind",
          collation: "binary",
        },
      ],
    },
    BdpReference: { type: Reference },
    BdpCallFrame: { type: Frame },
    ...replayNodes,
    BdpImportStep: { type: ImportStepNode },
    BdpImportPart: { type: ImportPart },
    BdpDescriptor: { type: ArchivedDescriptor },
    BdpScopeState: { type: State },
  },
  edges: {},
  indexes: [
    // The physical (graph, kind, resourceId, ordinal) index serves one history.
    defineNodeIndex(Revision, {
      name: "bdp_resource_revision",
      fields: ["resourceId", "ordinal"],
    }),
    defineNodeIndex(Revision, {
      name: "bdp_revision_ordinal",
      fields: ["ordinal"],
    }),
    defineNodeIndex(Revision, {
      name: "bdp_revision_origin",
      fields: ["origin"],
    }),
    // Where every identity stands now, in the order they were created.
    defineNodeIndex(Revision, {
      name: "bdp_revision_head",
      fields: ["supersededAt", "origin"],
    }),
    defineNodeIndex(Reference, {
      name: "bdp_reference_target",
      fields: ["targetId"],
    }),
    defineNodeIndex(Reference, {
      name: "bdp_reference_owner",
      fields: ["ownerId"],
    }),
    defineNodeIndex(Frame, {
      name: "bdp_call_frame_ordinal",
      fields: ["ordinal"],
    }),
    ...replayIndexes,
    defineNodeIndex(ImportStepNode, {
      name: "bdp_import_step_expiry",
      fields: ["expiresAt"],
    }),
    defineNodeIndex(ImportPart, {
      name: "bdp_import_part_transfer",
      fields: ["transfer"],
    }),
    defineNodeIndex(ArchivedDescriptor, {
      name: "bdp_descriptor_history",
      fields: ["resourceId", "sequence"],
    }),
  ],
});

export type GraphTransaction = Pick<
  TransactionContext<typeof graph>,
  "nodes" | "query"
>;
export const stateId = asNodeId<typeof State>("scope");

// A node as TypeGraph returns it: its props beside its kind, id, and metadata.
export type StoredNode = Readonly<{
  kind: unknown;
  id: unknown;
  meta: unknown;
}>;

export function nodeProps<T>(schema: z.ZodType<T>, node: StoredNode): T {
  const { kind: _kind, id: _id, meta: _meta, ...props } = node;
  return schema.parse(props);
}

// One node identity for several parts, however those parts are spelled.
export const compositeId = (...parts: ReadonlyArray<string | number>): string =>
  JSON.stringify(parts);

// A text as pieces that each stay well under the 2 MB a Durable Object row can
// hold, even when every character needs escaping.
const PART_LENGTH = 250_000;
export const textParts = (text: string): ReadonlyArray<string> =>
  Array.from({ length: Math.ceil(text.length / PART_LENGTH) }, (_, index) =>
    text.slice(index * PART_LENGTH, (index + 1) * PART_LENGTH),
  );
