import { z } from "zod";

import {
  absoluteUriSchema,
  metadataSchema,
  provenanceSchema,
  resourceRefSchema,
  resourceSchema,
} from "../contracts.ts";
import { outcomeSchema } from "./calls.ts";
import { transferFormatSchema } from "./model.ts";

// The records of the change log, the backup file and its import report.

const ordinalSchema = z.int().positive();
const tokenSchema = z.string().min(1);

// Names one unbroken run of a change log. A scope restored from a backup or
// rebuilt starts another, so no ordinal is compared across two.
export const epochSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,128}$/u, "Expected an epoch")
  .brand<"Epoch">();
export type Epoch = z.infer<typeof epochSchema>;

const envelopeObject = z.strictObject({
  epoch: epochSchema,
  ordinal: ordinalSchema,
  at: z.iso.datetime({ offset: true }),
  cause: tokenSchema.optional(),
  causedBy: tokenSchema.optional(),
  callId: tokenSchema.optional(),
  calledBy: tokenSchema.optional(),
});
const resourceChangeObject = envelopeObject.extend({
  transaction: tokenSchema,
  lastInTransaction: z.boolean(),
  subject: resourceRefSchema,
  subjectType: z.string().optional(),
  subjectAuthority: absoluteUriSchema.optional(),
});
const callEnterSchema = envelopeObject
  .extend({
    kind: z.literal("call-enter"),
    outputFormat: transferFormatSchema,
    operation: resourceRefSchema,
  })
  .readonly();
const callLeaveSchema = envelopeObject
  .extend({
    kind: z.literal("call-leave"),
    outputFormat: transferFormatSchema,
    streamed: z.boolean().optional(),
    outcome: outcomeSchema,
  })
  .readonly();
export const callFrameSchema = z.discriminatedUnion("kind", [
  callEnterSchema,
  callLeaveSchema,
]);
export type CallFrame = z.infer<typeof callFrameSchema>;

export const changeEventSchema = z.discriminatedUnion("kind", [
  resourceChangeObject
    .extend({ kind: z.literal("created"), representation: resourceSchema })
    .readonly(),
  resourceChangeObject
    .extend({
      kind: z.literal("updated"),
      content: z
        .strictObject({
          kind: z.literal("full"),
          representation: resourceSchema,
        })
        .readonly(),
    })
    .readonly(),
  resourceChangeObject
    .extend({
      kind: z.literal("deleted"),
      provenance: provenanceSchema.optional(),
    })
    .readonly(),
  callEnterSchema,
  callLeaveSchema,
]);
export type ChangeEvent = z.infer<typeof changeEventSchema>;

// One installed package that the records of a data-only file need.
const dataRequirementSchema = z
  .strictObject({
    authority: absoluteUriSchema,
    definitionAuthority: absoluteUriSchema,
    version: tokenSchema,
    documentSha256: z.string().regex(/^[0-9a-f]{64}$/u, "Expected a SHA-256"),
    // The authority each import alias was resolved to.
    imports: z.record(z.string(), absoluteUriSchema).readonly(),
  })
  .readonly();
export type DataRequirement = z.infer<typeof dataRequirementSchema>;

const openingObject = z.strictObject({
  scope: z.url({ protocol: /^https?$/u }),
  cursor: tokenSchema,
  changeEpoch: epochSchema.optional(),
  changeOrdinal: z.int().nonnegative().optional(),
  metadata: metadataSchema.optional(),
});
// What opens a file, and with it what the file holds: a whole backup, or the
// current data alone.
export const exportOpeningSchema = z
  .discriminatedUnion("kind", [
    openingObject
      .extend({
        kind: z.literal("export-begin"),
        history: z.boolean().optional(),
      })
      .readonly(),
    openingObject
      .extend({
        kind: z.literal("data-export-begin"),
        requirements: z
          .array(dataRequirementSchema)
          .refine(
            (items) =>
              new Set(items.map(({ authority }) => authority)).size ===
              items.length,
            "A requirement is repeated",
          )
          .readonly(),
      })
      .readonly(),
  ])
  .refine(
    ({ changeEpoch, changeOrdinal }) =>
      (changeEpoch === undefined) === (changeOrdinal === undefined),
    "changeEpoch and changeOrdinal come together",
  );
export type ExportOpening = z.infer<typeof exportOpeningSchema>;
export const exportEndSchema = z
  .strictObject({
    kind: z.literal("export-end"),
    count: z.int().nonnegative(),
    metadata: metadataSchema.optional(),
  })
  .readonly();
export type ExportEnd = z.infer<typeof exportEndSchema>;

const IMPORT_POLICIES = ["fail", "skip", "replace"] as const;
export const importPolicySchema = z.enum(IMPORT_POLICIES);
export type ImportPolicy = z.infer<typeof importPolicySchema>;

const importConflictSchema = z
  .strictObject({
    ordinal: ordinalSchema,
    id: resourceRefSchema.optional(),
    revision: tokenSchema.optional(),
    reason: z.string(),
  })
  .readonly();
export type ImportConflict = z.infer<typeof importConflictSchema>;

const countSchema = z.int().nonnegative();
export const importReportSchema = z
  .strictObject({
    imported: countSchema,
    skipped: countSchema,
    conflicts: z.array(importConflictSchema).readonly(),
    created: countSchema.optional(),
    updated: countSchema.optional(),
    unchanged: countSchema.optional(),
    identities: countSchema.optional(),
    revisions: countSchema.optional(),
  })
  .readonly();
export type ImportReport = z.infer<typeof importReportSchema>;

// Where a segmented import stands, and where its next segment goes.
export const importProgressSchema = z
  .strictObject({ receivedThrough: ordinalSchema, next: absoluteUriSchema })
  .readonly();
