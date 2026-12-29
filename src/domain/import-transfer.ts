import { z } from "zod";

import type { Fault } from "../contracts.ts";
import {
  importPolicySchema,
  importReportSchema,
} from "../contracts/transfer.ts";
import { assertNever, err, ok, type Result } from "../result.ts";
import { EXPORT_MODES, type ExportMode } from "./backup.ts";

// One backup sent over several requests. Each request answers one step, which
// is issued by the step before it, or by the sender's own key for the first.
// Accepting a segment settles its step with a reply, which every retry of the
// same request is given again, and issues the next step or ends the transfer.

// What the whole transfer was started with. Every request repeats the context.
const transferSchema = z
  .strictObject({
    transfer: z.uuid(),
    // Stands for who sends it, under which contract and with what metadata.
    context: z.string(),
    dryRun: z.boolean(),
    conflict: importPolicySchema,
  })
  .readonly();
type Transfer = z.infer<typeof transferSchema>;

const segmentReplySchema = z.discriminatedUnion("kind", [
  z
    .strictObject({
      kind: z.literal("progress"),
      receivedThrough: z.int().positive(),
      // Names the step the next segment answers.
      next: z.string(),
    })
    .readonly(),
  z
    .strictObject({ kind: z.literal("report"), report: importReportSchema })
    .readonly(),
]);
export type SegmentReply = z.infer<typeof segmentReplySchema>;

export const STEP_PHASES = ["issued", "settled", "expired"] as const;
const issuedSchema = z
  .strictObject({
    phase: z.literal("issued"),
    of: transferSchema,
    position: z.int().nonnegative(),
    // The resource records and bytes the steps before this one took in.
    records: z.int().nonnegative(),
    bytes: z.int().nonnegative(),
    // What the file holds, once its opening has come.
    mode: z.enum(EXPORT_MODES).optional(),
  })
  .readonly();
export type IssuedStep = z.infer<typeof issuedSchema>;
const settledSchema = z
  .strictObject({
    phase: z.literal("settled"),
    of: transferSchema,
    digest: z.string(),
    reply: segmentReplySchema,
  })
  .readonly();
export const importStepSchema = z.discriminatedUnion("phase", [
  issuedSchema,
  settledSchema,
  z.strictObject({ phase: z.literal("expired") }).readonly(),
]);
export type ImportStep = z.infer<typeof importStepSchema>;

export const firstStep = (of: Transfer): IssuedStep => ({
  phase: "issued",
  of,
  position: 0,
  records: 0,
  bytes: 0,
});

// One request as the step it answers sees it.
export type SegmentRequest = Readonly<{
  digest: string;
  context: string;
  // Sent with the first segment and its retries alone.
  options?: Pick<Transfer, "dryRun" | "conflict"> | undefined;
}>;

export const TRANSFER_REFUSALS = [
  "resource-not-found",
  "cursor-expired",
  "invalid-parameter",
] as const satisfies ReadonlyArray<Fault["code"]>;
type TransferRefusal = Readonly<{
  code: (typeof TRANSFER_REFUSALS)[number];
  detail?: string;
}>;

const refuse = (detail: string): Result<never, TransferRefusal> =>
  err({ code: "invalid-parameter", detail });

// Whether a request repeats a settled step or is the first to answer it.
export function planSegment(
  step: ImportStep | undefined,
  request: SegmentRequest,
): Result<
  | Readonly<{ kind: "replay"; reply: SegmentReply }>
  | Readonly<{ kind: "accept"; step: IssuedStep }>,
  TransferRefusal
> {
  if (step === undefined) return err({ code: "resource-not-found" });
  switch (step.phase) {
    case "expired":
      return err({ code: "cursor-expired" });
    case "issued":
    case "settled": {
      const { of } = step;
      const { options } = request;
      if (
        options !== undefined &&
        (options.dryRun !== of.dryRun || options.conflict !== of.conflict)
      )
        return refuse("The import key is bound to other options");
      if (of.context !== request.context)
        return refuse(
          "Every segment repeats the request metadata of the first",
        );
      if (step.phase === "issued") return ok({ kind: "accept", step });
      return step.digest === request.digest ?
          ok({ kind: "replay", reply: step.reply })
        : refuse("This step has already taken a different segment");
    }
    default:
      return assertNever(step);
  }
}

// What accepting a segment leaves: its step settled, and the step that follows
// unless the transfer is over.
export function settleStep(
  step: IssuedStep,
  input: Readonly<{
    digest: string;
    records: number;
    bytes: number;
    mode: ExportMode;
    reply: SegmentReply;
  }>,
): Readonly<{ settled: ImportStep; issued?: IssuedStep }> {
  const { digest, reply, records, bytes, mode } = input;
  const { of, position } = step;
  return {
    settled: { phase: "settled", of, digest, reply },
    ...(reply.kind === "report" ?
      {}
    : {
        issued: {
          phase: "issued",
          of,
          position: position + 1,
          records: step.records + records,
          bytes: step.bytes + bytes,
          mode,
        },
      }),
  };
}
