import { z } from "zod";

import {
  absoluteUriSchema,
  callerProvenanceSchema,
  jsonPatchSchema,
  type JsonValue,
  jsonValueSchema,
  metadataSchema,
  resourceIdSchema,
  revisionSchema,
  selectorSchema,
} from "../contracts.ts";
import {
  fieldPathSchema,
  filterSchema,
  queryExprSchema,
  sortKeySchema,
} from "./conditions.ts";
import { transferFormatSchema } from "./model.ts";

// The records a Call carries, and the arguments of the operations every
// versioned scope installs.

const tokenSchema = z.string().min(1);

export const idempotencyKeySchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,256}$/u)
  .brand<"IdempotencyKey">();
export type IdempotencyKey = z.infer<typeof idempotencyKeySchema>;

export const callRequestSchema = z
  .strictObject({
    outputFormat: transferFormatSchema.optional(),
    arguments: metadataSchema,
    causedBy: z.string().optional(),
    calledBy: z.string().optional(),
    provenance: callerProvenanceSchema.optional(),
    idempotencyKey: idempotencyKeySchema.optional(),
    metadata: metadataSchema.optional(),
  })
  .readonly();
export type CallRequest = z.infer<typeof callRequestSchema>;

export const problemSchema = z
  .looseObject({
    type: absoluteUriSchema,
    title: z.string(),
    status: z.int(),
    code: z.string(),
    retry: z.enum(["never", "after-state-change", "after-delay"]),
    detail: z.string().optional(),
    instance: absoluteUriSchema.optional(),
  })
  .readonly();
export type Problem = z.infer<typeof problemSchema>;

export const outcomeSchema = z.discriminatedUnion("kind", [
  z
    .strictObject({ kind: z.literal("success"), value: jsonValueSchema })
    .readonly(),
  z
    .strictObject({ kind: z.literal("failure"), error: jsonValueSchema })
    .readonly(),
  z
    .strictObject({ kind: z.literal("fault"), problem: problemSchema })
    .readonly(),
  z
    .strictObject({
      kind: z.literal("canceled"),
      reason: z.string().optional(),
    })
    .readonly(),
]);
export type Outcome = z.infer<typeof outcomeSchema>;

export const replySchema = z
  .strictObject({
    callId: tokenSchema,
    cause: tokenSchema,
    outcome: outcomeSchema,
    transaction: tokenSchema.optional(),
    metadata: metadataSchema.optional(),
  })
  .readonly();
export type Reply = z.infer<typeof replySchema>;

const editOf = <T extends JsonValue>(value: z.ZodType<T>) =>
  z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("replace"), value }).readonly(),
    z
      .strictObject({ kind: z.literal("merge"), value: metadataSchema })
      .readonly(),
    z
      .strictObject({
        kind: z.literal("jsonpatch"),
        operations: jsonPatchSchema,
      })
      .readonly(),
  ]);
const bodyEditSchema = editOf(jsonValueSchema);
const metadataEditSchema = editOf(metadataSchema);
export type Edit =
  z.infer<typeof bodyEditSchema> | z.infer<typeof metadataEditSchema>;

export const createArgumentsSchema = z
  .strictObject({
    type: z.string(),
    authority: absoluteUriSchema.nullable().optional(),
    body: jsonValueSchema.optional(),
    metadata: metadataSchema.optional(),
    requestedId: z
      .discriminatedUnion("kind", [
        z
          .strictObject({ kind: z.literal("exact"), value: resourceIdSchema })
          .readonly(),
        // Taken literally, so it brings its own separator if it wants one.
        z
          .strictObject({ kind: z.literal("prefix"), value: z.string().min(1) })
          .readonly(),
      ])
      .optional(),
  })
  .readonly();
export type CreateArguments = z.infer<typeof createArgumentsSchema>;

// A write's target: unpinned and in the addressed scope.
const targetSchema = z
  .strictObject({
    scope: z.null({ error: "A write cannot leave its scope" }).optional(),
    id: resourceIdSchema,
    rev: z.null({ error: "A write target cannot be pinned" }).optional(),
  })
  .readonly();

export const updateArgumentsSchema = z
  .strictObject({
    target: targetSchema,
    type: z.string().nullable().optional(),
    authority: absoluteUriSchema.nullable().optional(),
    body: bodyEditSchema.optional(),
    metadata: metadataEditSchema.optional(),
    ifRevision: revisionSchema.optional(),
    precondition: filterSchema.optional(),
    upsert: z.boolean().optional(),
    ifAbsent: z.boolean().optional(),
  })
  .refine(
    ({ upsert, ifAbsent, ifRevision, precondition }) =>
      ifAbsent !== true ||
      (upsert === true &&
        ifRevision === undefined &&
        precondition === undefined),
    "ifAbsent requires upsert and excludes the other guards",
  )
  .readonly();
export type UpdateArguments = z.infer<typeof updateArgumentsSchema>;

export const deleteArgumentsSchema = z
  .strictObject({
    target: targetSchema,
    ifRevision: revisionSchema.optional(),
    precondition: filterSchema.optional(),
    // The impact token of the preview this delete was confirmed against.
    ifAffected: z.string().optional(),
    cascade: z.boolean().optional(),
    dryRun: z.boolean().optional(),
  })
  .readonly();
export type DeleteArguments = z.infer<typeof deleteArgumentsSchema>;

// Omitted and zero both ask Core list for every match.
export const listArgumentsSchema = z
  .strictObject({
    where: filterSchema.optional(),
    sort: z.array(sortKeySchema).readonly().optional(),
    limit: z.int().nonnegative().optional(),
    select: selectorSchema.optional(),
    includeSystem: z.boolean().optional(),
  })
  .readonly();

export const showArgumentsSchema = z
  .strictObject({
    target: z
      .strictObject({
        scope: z.null({ error: "Show cannot leave its scope" }).optional(),
        id: resourceIdSchema,
        rev: revisionSchema.optional(),
      })
      .readonly(),
    select: selectorSchema.optional(),
  })
  .readonly();

export const queryArgumentsSchema = z
  .strictObject({
    where: queryExprSchema,
    sort: z.array(sortKeySchema).readonly().optional(),
    select: selectorSchema.optional(),
    limit: z.int().positive().optional(),
  })
  .readonly();

export const countArgumentsSchema = z
  .strictObject({ where: queryExprSchema.optional() })
  .readonly();

export const groupCountArgumentsSchema = z
  .strictObject({ by: fieldPathSchema, where: queryExprSchema.optional() })
  .readonly();

const SEARCH_MODES = ["lexical", "semantic", "hybrid"] as const;
export const searchArgumentsSchema = z
  .strictObject({
    text: z.string(),
    where: queryExprSchema.optional(),
    mode: z.enum(SEARCH_MODES),
    select: selectorSchema.optional(),
    limit: z.int().positive().optional(),
  })
  .readonly();

export const graphArgumentsSchema = z
  .strictObject({
    roots: z
      .array(
        z
          .strictObject({
            scope: z
              .null({ error: "A root cannot leave its scope" })
              .optional(),
            id: resourceIdSchema,
            rev: z.null({ error: "A root cannot be pinned" }).optional(),
          })
          .readonly(),
      )
      .readonly(),
    edgeTypes: z.array(z.string()).readonly().optional(),
    direction: z.enum(["out", "in", "both"]),
    depth: z.int().nonnegative(),
    select: selectorSchema.optional(),
    rootSelect: selectorSchema.optional(),
    neighborSelect: selectorSchema.optional(),
  })
  .readonly();
export type GraphArguments = z.infer<typeof graphArgumentsSchema>;
