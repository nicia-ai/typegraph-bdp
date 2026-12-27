import { z } from "zod";

import {
  type Fault,
  HTTP_STATUS,
  type JsonValue,
  type PageLimit,
  type ResourceId,
} from "../contracts.ts";
import {
  type CallRequest,
  idempotencyKeySchema,
  type Outcome,
  type Reply,
} from "../contracts/calls.ts";
import type { TransferFormat } from "../contracts/model.ts";
import { isJsonObject } from "../domain/json.ts";
import { elementOf, presentSuccess } from "../domain/presentation.ts";
import { isQueryable } from "../domain/query-arguments.ts";
import { fingerprintOf, successSchema } from "../engine/call.ts";
import { InterruptedCallError } from "../engine/run-call.ts";
import { AppError } from "../errors.ts";
import { problemOf } from "../problems.ts";
import { assertNever, ok, type Result } from "../result.ts";
import type { CallEngine, CallResult } from "../store.ts";
import { type CallIntake, readGetCall, readPostCall } from "./call-request.ts";
import type { Answer, Exchange, Intake } from "./exchange.ts";
import { callDelivery, type PageFormat } from "./formats.ts";
import { CALL_TITLE, servePage, serveSnapshot } from "./pages.ts";
import { unsupported } from "./reads.ts";
import {
  encodeJson,
  encodeLines,
  serveDocument,
  serveTransient,
  wrongMethod,
} from "./responses.ts";

// `/{operation}/-/call`: a Request in, and its settlement, a Markdown success or
// the items of a successful sequence out.

export async function serveCall(
  intake: Intake,
  operation: ResourceId,
): Promise<Answer> {
  const { scope, request, cause } = intake;
  const engine = scope.store.call;
  if (engine === undefined) return unsupported("call");
  const read = await readCall(intake, { engine, operation });
  if (!read.ok) return read;
  if (read.value instanceof Response) return ok(read.value);
  const call = read.value;
  try {
    return await runCall(call, { engine, operation });
  } catch (error) {
    // A Call that lost its store after dispatch is still a settlement, since a
    // bare Problem would say it never ran.
    if (!(error instanceof InterruptedCallError)) throw error;
    scope.reportFault({ error, cause });
    return ok(serveSettled(request, error.reply));
  }
}

// Finds the target, then checks the method it takes, then reads the request.
async function readCall(
  intake: Intake,
  target: Readonly<{ engine: CallEngine; operation: ResourceId }>,
): Promise<Result<CallIntake | Response, Fault>> {
  const { method } = intake.request;
  const { catalog } = intake.scope.store;
  const { engine, operation: id } = target;
  const installed = await engine.contract({ operation: id });
  if (!installed.ok) {
    if (method !== "POST" || installed.error.code === "method-not-allowed")
      return installed;
    // Only a key accepted while the operation was installed still answers.
    const kept = await readPostCall(intake, {
      ...target,
      installed: undefined,
    });
    return kept.ok ? kept : installed;
  }
  const operation = catalog.operations.get(id);
  const queryable =
    operation !== undefined && isQueryable(catalog.schemas, operation);
  if (method === "POST")
    return readPostCall(intake, { ...target, installed: installed.value });
  return method === "GET" && queryable ?
      readGetCall(intake, { operation, contract: installed.value })
    : ok(wrongMethod(["OPTIONS", ...(queryable ? ["GET"] : []), "POST"]));
}

async function runCall(
  { exchange, request, contract, size }: CallIntake,
  target: Readonly<{ engine: CallEngine; operation: ResourceId }>,
): Promise<Answer> {
  const delivery = callDelivery(exchange.preference, {
    formats: contract.responseFormats,
    size,
  });
  if (!delivery.ok) return delivery;
  const { value: wanted } = delivery;
  if (wanted.kind === "paged")
    return servePagedCall(exchange, { ...target, ...wanted, request });
  const called = await target.engine.call({
    home: exchange.scope.base.href,
    operation: target.operation,
    request,
    format: wanted.format,
  });
  return called.ok ?
      ok(serveReply(exchange, called.value, wanted.format))
    : called;
}

// Runs once, and every page is read from the one result: from the reply its key
// saved, or from memory where the scope saves none.
async function servePagedCall(
  exchange: Exchange,
  input: Readonly<{
    engine: CallEngine;
    operation: ResourceId;
    request: CallRequest;
    size: PageLimit;
    format: PageFormat;
  }>,
): Promise<Answer> {
  const { engine, operation, size, format } = input;
  const key =
    input.request.idempotencyKey ??
    (engine.saved === undefined ?
      undefined
    : idempotencyKeySchema.parse(`page-${crypto.randomUUID()}`));
  const request: CallRequest = {
    ...input.request,
    ...(key === undefined ? {} : { idempotencyKey: key }),
  };
  const called = await engine.call({
    home: exchange.scope.base.href,
    operation,
    request,
    format,
  });
  if (!called.ok) return called;
  const { reply, contract } = called.value;
  if (reply.outcome.kind !== "success")
    return ok(serveReply(exchange, called.value, format));
  if (key === undefined)
    return serveSnapshot(
      exchange,
      {
        title: CALL_TITLE,
        element: elementOf(
          exchange.scope.store.catalog,
          successSchema(contract),
        ),
        items: z.array(z.json()).parse(reply.outcome.value),
      },
      { size, format },
    );
  return servePage(exchange, {
    position: {
      read: "call",
      key,
      fingerprint: fingerprintOf({ operation, request }),
      offset: 0,
    },
    size,
    format,
  });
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

const CALL_ID_HEADER = "BDP-Call-Id";
const CAUSE_HEADER = "BDP-Cause";

// A settlement as whole JSON. A GET answers with the Outcome alone, and says in
// headers which run it came from.
function serveSettled(request: Request, reply: Reply): Response {
  const { outcome, callId, cause } = reply;
  if (request.method === "POST")
    return serveTransient({
      format: "json",
      text: encodeJson(reply),
      status: statusOf(outcome),
    });
  const text = encodeJson(outcome);
  const observed = {
    [CALL_ID_HEADER]: JSON.stringify(callId),
    [CAUSE_HEADER]: JSON.stringify(cause),
  };
  return outcome.kind === "success" ?
      serveDocument(request, { format: "json", text, observed })
    : serveTransient({
        format: "json",
        text,
        status: statusOf(outcome),
        headers: observed,
      });
}

// Only a success takes the negotiated format. Every other outcome is whole
// JSON, sent before anything streams.
function serveReply(
  { scope, request }: Exchange,
  { reply, contract }: CallResult,
  format: TransferFormat,
): Response {
  const { outcome } = reply;
  if (outcome.kind !== "success") return serveSettled(request, reply);
  const deliver = (text: string): Response =>
    request.method === "POST" ?
      serveTransient({ format, text })
    : serveDocument(request, { format, text });
  switch (format) {
    case "json":
      return serveSettled(request, reply);
    case "markdown":
      return deliver(
        presentSuccess(
          { catalog: scope.store.catalog, base: scope.base.href },
          successSchema(contract),
          outcome.value,
        ),
      );
    case "jsonl":
    case "sse": {
      const items = z.array(z.json()).parse(outcome.value);
      const { text, failed } = streamOf({ reply, items, format });
      return failed ? serveTransient({ format, text }) : deliver(text);
    }
    case "page":
      throw new AppError("internal", "A page was delivered whole");
    default:
      return assertNever(format);
  }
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
): Readonly<{ text: string; failed: boolean }> {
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
  const text =
    format === "jsonl" ?
      encodeLines(failure === undefined ? delivered : [...delivered, failure])
    : [
        ...delivered.map((item) => `data: ${encodeJson(item)}\n\n`),
        ...(failure === undefined ?
          []
        : [`event: failure\ndata: ${encodeJson(failure)}\n\n`]),
      ].join("");
  return { text, failed: failure !== undefined };
}
