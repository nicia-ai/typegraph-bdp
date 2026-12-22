import { z } from "zod";

import {
  absoluteUriSchema,
  resourceRefSchema,
  resourceSchema,
} from "../contracts.ts";
import { outcomeSchema } from "./calls.ts";

// The records of the change log, the backup file and its import report.

const ordinalSchema = z.int().positive();
const tokenSchema = z.string().min(1);

const envelopeObject = z.strictObject({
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
  .extend({ kind: z.literal("call-enter"), operation: resourceRefSchema })
  .readonly();
const callLeaveSchema = envelopeObject
  .extend({
    kind: z.literal("call-leave"),
    streamed: z.boolean().optional(),
    outcome: outcomeSchema,
  })
  .readonly();
export const callFrameSchema = z.discriminatedUnion("kind", [
  callEnterSchema,
  callLeaveSchema,
]);
export type CallFrame = z.infer<typeof callFrameSchema>;

const deletedProvenance = resourceSchema.options[0]
  .unwrap()
  .shape.provenance.unwrap();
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
    .extend({ kind: z.literal("deleted"), provenance: deletedProvenance })
    .readonly(),
  callEnterSchema,
  callLeaveSchema,
]);
export type ChangeEvent = z.infer<typeof changeEventSchema>;

export const exportBeginSchema = z
  .strictObject({
    kind: z.literal("export-begin"),
    scope: z.url({ protocol: /^https?$/u }),
    cursor: tokenSchema,
    history: z.boolean().optional(),
    changeOrdinal: z.int().nonnegative().optional(),
  })
  .readonly();
export type ExportBegin = z.infer<typeof exportBeginSchema>;
export const exportEndSchema = z
  .strictObject({
    kind: z.literal("export-end"),
    count: z.int().nonnegative(),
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
