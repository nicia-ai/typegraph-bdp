import type { Fault, PageLimit } from "../contracts.ts";
import type { TransferFormat } from "../contracts/model.ts";
import {
  type ChangeEvent,
  changeEventSchema,
  type Epoch,
  epochSchema,
} from "../contracts/transfer.ts";
import { invalid } from "../domain/fault.ts";
import { AppError } from "../errors.ts";
import { err, ok, type Result } from "../result.ts";
import type { ChangeBatch, ChangeLog } from "../store.ts";
import type { Answer, Exchange } from "./exchange.ts";
import {
  type Pairs,
  readPosition,
  readPositive,
  readQuery,
  windowOf,
} from "./query.ts";
import { unsupported } from "./reads.ts";
import { refuseConditional, serveStream } from "./responses.ts";

// `GET /-/changes`: every event after an ordinal, as JSON Lines through the
// head the read began at, or as server-sent events that go on to follow new
// commits. Either stops at `limit`.

const KEEPALIVE_MS = 15_000;
const KEEPALIVE = ": keepalive\n\n";

const EPOCH_HEADER = "BDP-Change-Epoch";
const RESUME_HEADER = "Last-Event-ID";

type Walk = Readonly<{
  log: ChangeLog;
  first: ChangeBatch;
  after: number;
  limit: number;
}>;

// Where a reader left off, and in which log.
type Checkpoint = Readonly<{ epoch: Epoch | undefined; after: number }>;

function readChangesStart(
  query: Pairs,
): Result<Checkpoint & Readonly<{ limit: number | undefined }>, Fault> {
  const named = readQuery(query, ["epoch", "after", "limit"]);
  if (!named.ok) return named;
  const limit = readPositive("limit", named.value.limit);
  if (!limit.ok) return limit;
  const after = readPosition("after", named.value.after);
  if (!after.ok) return after;
  const epoch = epochSchema.optional().safeParse(named.value.epoch);
  if (!epoch.success) return invalid("epoch must be an epoch token");
  return ok({
    epoch: epoch.data,
    after: after.value ?? 0,
    limit: limit.value,
  });
}

// A reconnecting reader resumes past the last event it saw, whatever position
// its original URL named.
function readResume(raw: string): Result<Checkpoint, Fault> {
  const split = raw.indexOf(":");
  const epoch = epochSchema.safeParse(raw.slice(0, Math.max(split, 0)));
  const after = readPosition(RESUME_HEADER, raw.slice(split + 1));
  return epoch.success && after.ok && after.value !== undefined ?
      ok({ epoch: epoch.data, after: after.value })
    : invalid(`${RESUME_HEADER} is an epoch, a colon and an ordinal`);
}

// Whether what was read carries on from a checkpoint. Ordinals of two logs are
// never compared.
function checkContinuity(
  { epoch, head }: Pick<ChangeBatch, "epoch" | "head">,
  from: Checkpoint,
): Result<undefined, Fault> {
  if (from.epoch === undefined && from.after > 0)
    return invalid("A positive after needs the epoch it was read in");
  if (from.epoch !== undefined && from.epoch !== epoch)
    return err({
      code: "cursor-expired",
      detail: "The change log was replaced. Take a new baseline",
    });
  return from.after > head ?
      invalid("after is beyond the end of the log")
    : ok(undefined);
}

export async function serveChanges(
  exchange: Exchange,
  format: TransferFormat,
): Promise<Answer> {
  const { scope, request, query, cause } = exchange;
  const { changes: log } = scope.store;
  if (log === undefined) return unsupported("changes");
  const start = readChangesStart(query);
  if (!start.ok) return start;
  const unconditional = refuseConditional(request);
  if (!unconditional.ok) return unconditional;
  const { limit = Number.POSITIVE_INFINITY, ...opened } = start.value;
  const seen = format === "sse" ? request.headers.get(RESUME_HEADER) : null;
  const from = seen === null ? ok(opened) : readResume(seen);
  if (!from.ok) return from;
  const { after } = from.value;
  const first = await log.read({ after, limit: windowFor(limit) });
  const continuous = checkContinuity(first, from.value);
  if (!continuous.ok) return continuous;
  const walk: Walk = { log, first, after, limit };
  const left = new AbortController();
  const signal = AbortSignal.any([request.signal, left.signal]);
  return ok(
    serveStream({
      format,
      headers: { [EPOCH_HEADER]: first.epoch },
      chunks: format === "sse" ? followed(walk, signal) : caughtUp(walk),
      reportFault: (error) => {
        scope.reportFault({ error, cause });
      },
      abandon: () => {
        left.abort();
      },
    }),
  );
}

// A log replaced under a reader ends its stream short, and is never spliced on.
async function readOn(
  log: ChangeLog,
  epoch: Epoch,
  input: Parameters<ChangeLog["read"]>[0],
): Promise<ChangeBatch> {
  const batch = await log.read(input);
  if (batch.epoch !== epoch)
    throw new AppError("internal", "The change log was replaced mid-stream");
  return batch;
}

const windowFor = (remaining: number): PageLimit =>
  windowOf(Number.isFinite(remaining) ? remaining : undefined);

// Each batch of events through the head the first one read, or `limit` events.
async function* batches(
  walk: Walk,
): AsyncGenerator<ReadonlyArray<ChangeEvent>, number> {
  const { log, first, limit } = walk;
  let batch = first;
  let position = walk.after;
  let remaining = limit;
  for (;;) {
    if (batch.items.length > 0) yield batch.items;
    remaining -= batch.items.length;
    position = batch.items.at(-1)?.ordinal ?? position;
    if (remaining <= 0 || batch.items.length === 0 || position >= batch.head)
      return position;
    batch = await readOn(log, first.epoch, {
      after: position,
      limit: windowFor(remaining),
      through: batch.head,
    });
  }
}

const lineOf = (event: ChangeEvent): string =>
  `${JSON.stringify(changeEventSchema.parse(event))}\n`;
const messageOf = (event: ChangeEvent): string =>
  `id: ${event.epoch}:${String(event.ordinal)}\ndata: ${JSON.stringify(changeEventSchema.parse(event))}\n\n`;

async function* caughtUp(walk: Walk): AsyncGenerator<string, void> {
  for await (const events of batches(walk)) yield events.map(lineOf).join("");
}

// The opening comment sends the headers before any event exists.
async function* followed(
  walk: Walk,
  signal: AbortSignal,
): AsyncGenerator<string, void> {
  const { log } = walk;
  let { first, after, limit } = walk;
  let spoke = Date.now();
  yield KEEPALIVE;
  while (!signal.aborted) {
    for await (const events of batches({ log, first, after, limit })) {
      yield events.map(messageOf).join("");
      limit -= events.length;
      after = events.at(-1)?.ordinal ?? after;
      spoke = Date.now();
    }
    if (limit <= 0) return;
    await log.next(signal);
    if (Date.now() - spoke >= KEEPALIVE_MS) {
      yield KEEPALIVE;
      spoke = Date.now();
    }
    first = await readOn(log, first.epoch, {
      after,
      limit: windowFor(limit),
    });
  }
}
