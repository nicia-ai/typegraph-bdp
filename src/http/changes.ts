import type { Fault, PageLimit } from "../contracts.ts";
import { type ChangeEvent, changeEventSchema } from "../contracts/transfer.ts";
import { ok, type Result } from "../result.ts";
import type { ChangeBatch, ChangeLog } from "../store.ts";
import type { Answer, Exchange } from "./exchange.ts";
import { negotiate } from "./formats.ts";
import { readLimit, readPosition, readQuery, windowOf } from "./query.ts";
import { unsupported } from "./reads.ts";
import { serveStream } from "./responses.ts";

// `GET /-/changes`: every event after an ordinal, as JSON Lines through the
// head the read began at, or as server-sent events that go on to follow new
// commits. Either stops at `limit`.

const KEEPALIVE_MS = 15_000;
const KEEPALIVE = ": keepalive\n\n";

type Walk = Readonly<{
  log: ChangeLog;
  first: ChangeBatch;
  after: number;
  limit: number;
}>;

export async function serveChanges(exchange: Exchange): Promise<Answer> {
  const { scope, request, url, cause } = exchange;
  const { changes: log } = scope.store;
  if (log === undefined) return unsupported("changes");
  const query = readQuery(url, ["after", "limit"]);
  if (!query.ok) return query;
  const limit = readLimit(query.value.limit);
  if (!limit.ok) return limit;
  const format = negotiate(request, ["jsonl", "sse"]);
  if (!format.ok) return format;
  const after = readStart({
    request,
    after: query.value.after,
    resumable: format.value === "sse",
  });
  if (!after.ok) return after;
  const { limit: window, value: position } = {
    limit: limit.value ?? Number.POSITIVE_INFINITY,
    value: after.value,
  };
  const walk: Walk = {
    log,
    first: await log.read({ after: position, limit: windowFor(window) }),
    after: position,
    limit: window,
  };
  const left = new AbortController();
  const signal = AbortSignal.any([request.signal, left.signal]);
  return ok(
    serveStream({
      format: format.value,
      chunks: format.value === "sse" ? followed(walk, signal) : caughtUp(walk),
      reportFault: (error) => {
        scope.reportFault({ error, cause });
      },
      abandon: () => {
        left.abort();
      },
    }),
  );
}

// A reconnecting reader resumes past the last event it saw, whatever position
// its original URL named.
function readStart(
  input: Readonly<{
    request: Request;
    after: string | undefined;
    resumable: boolean;
  }>,
): Result<number, Fault> {
  const { request, after, resumable } = input;
  const opened = readPosition("after", after);
  if (!opened.ok) return opened;
  const seen =
    resumable ?
      readPosition(
        "Last-Event-ID",
        request.headers.get("last-event-id") ?? undefined,
      )
    : ok(undefined);
  return seen.ok ? ok(seen.value ?? opened.value ?? 0) : seen;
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
    batch = await log.read({
      after: position,
      limit: windowFor(remaining),
      through: batch.head,
    });
  }
}

const lineOf = (event: ChangeEvent): string =>
  `${JSON.stringify(changeEventSchema.parse(event))}\n`;
const messageOf = (event: ChangeEvent): string =>
  `id: ${String(event.ordinal)}\ndata: ${JSON.stringify(changeEventSchema.parse(event))}\n\n`;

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
    first = await log.read({ after, limit: windowFor(limit) });
  }
}
