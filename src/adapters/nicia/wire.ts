import { z } from "zod";

// The public Nicia Brain API, as it answers a Brain key. Reads are parsed
// strictly, so a member this gateway does not know is never relayed. An answer
// to a write is not: an unknown member must not hide a write that landed.

export const brainAddress = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[^/\s]+$/u)
  .refine((value) => value.isWellFormed() && value !== "." && value !== "..");

const RECORD_ID = "[a-z0-9]+(?:-[a-z0-9]+)*";
export const RECORD_ID_PREFIX = new RegExp(`^${RECORD_ID}`, "u");
export const niciaRecordId = z
  .string()
  .max(509)
  .regex(new RegExp(`^${RECORD_ID}$`, "u"));
const jsonObject = z.record(z.string(), z.json()).readonly();

const niciaRecord = z
  .strictObject({
    id: niciaRecordId,
    kind: z
      .string()
      .max(64)
      .regex(/^[a-z][a-z0-9_]*$/u)
      .optional(),
    label: z.string().optional(),
    fields: jsonObject,
    links: z
      .record(z.string(), z.array(niciaRecordId).readonly())
      .readonly()
      .optional(),
    sources: z.array(z.string()).readonly().optional(),
    evidence: z.array(jsonObject).readonly().optional(),
    undeclared: z.array(z.string()).readonly().optional(),
    validity: jsonObject.optional(),
    verification: jsonObject.optional(),
    support: jsonObject.optional(),
    confirmed: z.boolean().optional(),
    lastConfirmed: jsonObject.optional(),
    release: z
      .strictObject({ number: z.int().positive() })
      .readonly()
      .optional(),
    pending: z
      .strictObject({ source: z.string().min(1), snapshot: z.string().min(1) })
      .readonly()
      .optional(),
    token: z.string().min(1),
    updatedAt: z.iso.datetime(),
  })
  .readonly();
export type NiciaRecord = z.infer<typeof niciaRecord>;

const niciaWarning = z
  .strictObject({
    kind: z.enum([
      "processing",
      "access_scoped",
      "truncated",
      "staged_pending",
      "contested",
      "answer_not_current",
      "evidence_moved",
      "outdated_values",
      "import_processing",
      "historical_annotations_unavailable",
    ]),
    count: z.int().nonnegative().optional(),
    detail: z.string().optional(),
    subject: niciaRecordId.optional(),
    predicate: z.string().optional(),
  })
  .readonly();

// What every read says about itself beside what it serves.
const readContext = {
  receipt: z.string().min(1),
  staged: z.int().nonnegative().nullable(),
  warnings: z.array(niciaWarning).readonly(),
};
export type ReadContext = Readonly<{
  [Name in keyof typeof readContext]: z.infer<(typeof readContext)[Name]>;
}>;

const envelope = <S extends z.ZodType>(data: S) =>
  z.strictObject({ data }).readonly();

export const pointEnvelope = envelope(
  z.strictObject({ record: niciaRecord, ...readContext }).readonly(),
);
export const queryEnvelope = envelope(
  z
    .strictObject({
      records: z.array(niciaRecord).readonly(),
      ...readContext,
      nextCursor: z.string().min(1).optional(),
    })
    .readonly(),
);

export const brainEnvelope = envelope(
  z
    .strictObject({
      brain: z
        .strictObject({
          id: brainAddress,
          generation: z.string().min(1),
          handle: brainAddress,
          name: z.string(),
          purpose: z.string().optional(),
          schema: z.string(),
          mode: z.enum(["reviewed", "trivial", "open", "unrestricted"]),
          metadata: jsonObject,
          documentCount: z.int().nonnegative().optional(),
          recordCount: z.int().nonnegative().optional(),
          createdAt: z.iso.datetime(),
          updatedAt: z.iso.datetime().optional(),
        })
        .readonly(),
    })
    .readonly(),
);

// The values a write may state, narrower than those a read can serve.
export const writableField = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.null(),
  z.array(z.string()).readonly(),
]);
export const linkTargets = z.array(niciaRecordId).readonly();

export const writeEnvelope = z
  .object({
    data: z.object({
      record: z.object({ token: z.string().min(1).optional() }).optional(),
      change: z.object({
        id: z.string().min(1).optional(),
        status: z.string(),
        reason: z.string().optional(),
      }),
    }),
  })
  .readonly();

const changeId = z.string().min(1).max(200);
export const changesEnvelope = z
  .object({
    data: z.object({
      changes: z.array(z.object({ id: changeId })).readonly(),
      nextCursor: z.string().min(1).optional(),
    }),
  })
  .readonly();

const lifecycle = z.object({
  decision: z.enum(["pending", "approved", "rejected", "superseded"]),
  application: z.enum([
    "not_applied",
    "scheduled",
    "blocked",
    "applied",
    "cancelled",
  ]),
  revision: z.string().min(1),
  blockedReason: z.string().optional(),
});
export type Lifecycle = z.infer<typeof lifecycle>;
export const lifecycleEnvelope = z
  .object({ data: z.object({ lifecycle }) })
  .readonly();
export const changeEnvelope = z
  .object({
    data: z.object({
      change: z.object({
        id: changeId,
        reason: z.string().optional(),
        author: jsonObject.optional(),
        decidedBy: jsonObject.optional(),
        records: z.array(jsonObject).readonly().optional(),
        documents: z.array(jsonObject).readonly().optional(),
        consoleUrl: z.string(),
        createdAt: z.iso.datetime(),
      }),
      // Absent on a write that policy admitted without review.
      lifecycle: lifecycle.optional(),
    }),
  })
  .readonly();
export type NiciaChange = z.infer<typeof changeEnvelope>["data"];

export const errorEnvelope = z
  .object({
    error: z.object({
      message: z.string(),
      details: z.object({ reason: z.string().optional() }).optional(),
    }),
  })
  .readonly();
