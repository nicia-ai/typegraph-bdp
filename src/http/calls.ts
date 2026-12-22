import { z } from "zod";

import {
  type Fault,
  HTTP_STATUS,
  type JsonValue,
  jsonValueSchema,
  LIMITS,
  type Metadata,
  type ResourceId,
} from "../contracts.ts";
import {
  type CallRequest,
  callRequestSchema,
  idempotencyKeySchema,
  type Outcome,
  type Reply,
} from "../contracts/calls.ts";
import type { TransferFormat } from "../contracts/model.ts";
import { isJsonObject, withMember } from "../domain/json.ts";
import { presentSuccess } from "../domain/presentation.ts";
import {
  type CallContract,
  fingerprintOf,
  successSchema,
} from "../engine/call.ts";
import { InterruptedCallError } from "../engine/run-call.ts";
import { duplicateMember, parseJson, parseJsonWith } from "../parsing.ts";
import { problemOf } from "../problems.ts";
import { assertNever, err, ok, type Result } from "../result.ts";
import type { CallEngine, CallResult } from "../store.ts";
import { linesOf, readText } from "./body.ts";
import type { Answer, Exchange } from "./exchange.ts";
import { negotiate, requestFormat } from "./formats.ts";
import { PAGE_SIZE } from "./page-position.ts";
import { PAGE_FORMATS, servePage } from "./pages.ts";
import { invalid, malformed, readPageSize, readQuery } from "./query.ts";
import { unsupported } from "./reads.ts";
import { encodeJson, encodeLines, serveTransient } from "./responses.ts";

// `POST /{operation}/-/call`: a Request in, and a Reply, a Markdown success or
// the items of a successful sequence out.

// Client output preferences travel in `Accept` alone.
const OUTPUT_MODE = "outputmode";

export async function serveCall(
  exchange: Exchange,
  operation: ResourceId,
): Promise<Answer> {
  const { scope, request, url } = exchange;
  const engine = scope.store.call;
  if (engine === undefined) return unsupported("call");
  const query = readQuery(url, [PAGE_SIZE]);
  if (!query.ok) return query;
  const size = readPageSize(query.value.pageSize);
  if (!size.ok) return size;
  const sent = await readRequest({ request, engine, operation });
  if (!sent.ok) return sent;
  const pageSize = size.value;
  if (pageSize !== undefined)
    return settling(exchange, () =>
      servePagedCall(exchange, {
        engine,
        operation,
        request: sent.value,
        size: pageSize,
      }),
    );
  return settling(exchange, async () => {
    const called = await engine.call({
      operation,
      request: sent.value,
      negotiate: ([first, ...others]) =>
        first === undefined ?
          err({ code: "not-acceptable" })
        : negotiate(request, [first, ...others]),
    });
    return called.ok ? ok(serveReply(exchange, called.value)) : called;
  });
}

// A Call that lost its store after dispatch still answers with a Reply, since a
// bare Problem would say it never ran.
async function settling(
  { scope, cause }: Exchange,
  run: () => Promise<Answer>,
): Promise<Answer> {
  try {
    return await run();
  } catch (error) {
    if (!(error instanceof InterruptedCallError)) throw error;
    scope.reportFault({ error, cause });
    return ok(serveJson(error.reply));
  }
}

// Runs once under a key, its own if the caller sent none, so that every page
// is read from the one reply that key saved.
async function servePagedCall(
  exchange: Exchange,
  input: Readonly<{
    engine: CallEngine;
    operation: ResourceId;
    request: CallRequest;
    size: number;
  }>,
): Promise<Answer> {
  const { engine, operation, size } = input;
  if (engine.saved === undefined) return unsupported("paged Calls");
  const key =
    input.request.idempotencyKey ??
    idempotencyKeySchema.parse(`page-${crypto.randomUUID()}`);
  const request: CallRequest = { ...input.request, idempotencyKey: key };
  const called = await engine.call({
    operation,
    request,
    negotiate: (formats) =>
      formats.includes("jsonl") ?
        negotiate(exchange.request, PAGE_FORMATS)
      : invalid("pageSize applies only to an operation returning a sequence"),
  });
  if (!called.ok) return called;
  if (called.value.reply.outcome.kind !== "success")
    return ok(serveReply(exchange, called.value));
  return servePage(exchange, {
    position: {
      read: "call",
      key,
      fingerprint: fingerprintOf({ operation, request }),
      offset: 0,
    },
    size,
    format: called.value.format === "markdown" ? "markdown" : "json",
  });
}

async function readRequest(
  input: Readonly<{
    request: Request;
    engine: CallEngine;
    operation: ResourceId;
  }>,
): Promise<Result<CallRequest, Fault>> {
  const { request, engine, operation } = input;
  const media = requestFormat(request, ["json", "jsonl"]);
  if (!media.ok) return media;
  const text = await readText(request, LIMITS.requestBodyBytes);
  if (!text.ok) return text;
  const lines = media.value === "json" ? ok([text.value]) : linesOf(text.value);
  if (!lines.ok) return lines;
  const [first = "", ...items] = lines.value;
  const parsed = parseRequest(first);
  if (!parsed.ok) return parsed;
  const contract = await engine.contract({
    operation,
    key: parsed.value.idempotencyKey,
  });
  if (!contract.ok) return contract;
  const accepted = requestFormat(request, contract.value.requestFormats);
  if (!accepted.ok) return accepted;
  return accepted.value === "jsonl" ?
      bindItems({ request: parsed.value, contract: contract.value, items })
    : parsed;
}

function parseRequest(text: string): Result<CallRequest, Fault> {
  const request = parseJsonWith(text, callRequestSchema);
  if (!request.ok) return malformed(request.error);
  const repeated = duplicateMember(text);
  if (repeated !== undefined)
    return (repeated[0] === "metadata" ? invalid : malformed)(
      `Repeated member: ${repeated.join(".")}`,
    );
  const reserved = Object.keys(request.value.metadata ?? {}).find(
    (name) => name.toLowerCase() === OUTPUT_MODE,
  );
  return reserved === undefined ? request : (
      invalid(`The metadata name ${reserved} is reserved. Use Accept`)
    );
}

// The lines after the first are the items of the one sequence parameter.
function bindItems(
  input: Readonly<{
    request: CallRequest;
    contract: CallContract;
    items: ReadonlyArray<string>;
  }>,
): Result<CallRequest, Fault> {
  const { request, contract, items } = input;
  const { upload } = contract;
  if (upload === undefined)
    return malformed("This operation takes no uploaded sequence");
  if (Object.hasOwn(request.arguments, upload))
    return malformed(`${upload} is bound by the lines after the first`);
  const values: JsonValue[] = [];
  for (const [index, line] of items.entries()) {
    const value = parseJson(line);
    if (!value.ok)
      return malformed(`Line ${index + 2}: ${value.error.message}`);
    const repeated = duplicateMember(line);
    if (repeated !== undefined)
      return malformed(
        `Line ${index + 2}: repeated member ${repeated.join(".")}`,
      );
    values.push(jsonValueSchema.parse(value.value));
  }
  const bound: Metadata = withMember(request.arguments, upload, values);
  return ok({ ...request, arguments: bound });
}

function statusOf(outcome: Outcome): number {
  switch (outcome.kind) {
    case "success":
    case "canceled":
      return HTTP_STATUS.OK;
    case "failure":
      return HTTP_STATUS.CONFLICT;
    case "fault":
      return outcome.problem.status;
    default:
      return assertNever(outcome);
  }
}

const serveJson = (reply: Reply): Response =>
  serveTransient({
    format: "json",
    text: encodeJson(reply),
    status: statusOf(reply.outcome),
  });

// Only a success takes the negotiated format. Every other outcome is an
// ordinary JSON Reply, sent before anything streams.
function serveReply(
  { scope }: Exchange,
  { reply, contract, format }: CallResult,
): Response {
  const { outcome } = reply;
  if (outcome.kind !== "success" || format === "json") return serveJson(reply);
  if (format === "markdown") {
    const text = presentSuccess(
      { catalog: scope.store.catalog, base: scope.base.href },
      successSchema(contract),
      outcome.value,
    );
    // Model: a value Markdown cannot hold whole is read as JSON.
    return text === undefined ?
        serveJson(reply)
      : serveTransient({ format, text });
  }
  return serveTransient({
    format,
    text: streamOf({
      reply,
      items: z.array(z.json()).parse(outcome.value),
      format,
    }),
  });
}

const STREAM_ERROR = { $bdp: "urn:bdp:stream:error" } as const;

const isStreamError = (item: JsonValue): boolean =>
  isJsonObject(item) && item["$bdp"] === STREAM_ERROR.$bdp;

// The items of a successful stream, ending cleanly. An item that would read as
// the terminal error is never sent as data: delivery fails there instead.
function streamOf(
  input: Readonly<{
    reply: Reply;
    items: ReadonlyArray<JsonValue>;
    format: Extract<TransferFormat, "jsonl" | "sse">;
  }>,
): string {
  const { reply, items, format } = input;
  const collision = items.findIndex(isStreamError);
  const delivered = collision < 0 ? items : items.slice(0, collision);
  const failure =
    collision < 0 ? undefined : (
      {
        ...STREAM_ERROR,
        ...reply,
        outcome: {
          kind: "fault",
          problem: problemOf({
            code: "not-acceptable",
            detail: `Item ${String(collision + 1)} cannot be streamed; read the result as JSON`,
          }),
        },
      }
    );
  switch (format) {
    case "jsonl":
      return encodeLines(
        failure === undefined ? delivered : [...delivered, failure],
      );
    case "sse":
      return [
        ...delivered.map((item) => `data: ${encodeJson(item)}\n\n`),
        ...(failure === undefined ?
          []
        : [`event: failure\ndata: ${encodeJson(failure)}\n\n`]),
      ].join("");
    default:
      return assertNever(format);
  }
}
