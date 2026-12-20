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
  type Outcome,
  type Reply,
} from "../contracts/calls.ts";
import type { TransferFormat } from "../contracts/model.ts";
import { withMember } from "../domain/json.ts";
import { presentSuccess } from "../domain/presentation.ts";
import {
  type CallContract,
  splitSuccess,
  successSchema,
} from "../engine/call.ts";
import { duplicateMember, parseJson, parseJsonWith } from "../parsing.ts";
import { assertNever, err, ok, type Result } from "../result.ts";
import type { CallEngine, CallResult } from "../store.ts";
import { linesOf, readText } from "./body.ts";
import type { Answer, Exchange } from "./exchange.ts";
import { negotiate, requestFormat } from "./formats.ts";
import { invalid, malformed, readQuery } from "./query.ts";
import { unsupported } from "./reads.ts";
import { encodeJson, encodeLines, serveTransient } from "./responses.ts";

// `POST /{operation}/-/call`: a Request in, and a Reply, a Markdown success or
// a settled stream out.

// Client output preferences travel in `Accept` alone.
const OUTPUT_MODE = "outputmode";

export async function serveCall(
  exchange: Exchange,
  operation: ResourceId,
): Promise<Answer> {
  const { scope, request, url } = exchange;
  const engine = scope.store.call;
  if (engine === undefined) return unsupported("call");
  const query = readQuery(url, []);
  if (!query.ok) return query;
  const sent = await readRequest({ request, engine, operation });
  if (!sent.ok) return sent;
  const called = await engine.call({
    operation,
    request: sent.value,
    negotiate: ([first, ...others]) =>
      first === undefined ?
        err({ code: "not-acceptable" })
      : negotiate(request, [first, ...others]),
  });
  if (!called.ok) return called;
  return ok(serveReply(exchange, called.value));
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

// Only a success takes the negotiated format. Every other outcome is an
// ordinary JSON Reply.
function serveReply(
  { scope }: Exchange,
  { reply, contract, format }: CallResult,
): Response {
  const { outcome } = reply;
  if (outcome.kind !== "success" || format === "json")
    return serveTransient({
      format: "json",
      text: encodeJson(reply),
      status: statusOf(outcome),
    });
  if (format === "markdown")
    return serveTransient({
      format,
      text: presentSuccess(
        { catalog: scope.store.catalog, base: scope.base.href },
        successSchema(contract),
        outcome.value,
      ),
    });
  return serveTransient({
    format,
    text: settledStream({ reply, contract, value: outcome.value, format }),
  });
}

// The opening carries everything but the items, and only the last record
// settles the Call.
function settledStream(
  input: Readonly<{
    reply: Reply;
    contract: CallContract;
    value: JsonValue;
    format: Extract<TransferFormat, "jsonl" | "sse">;
  }>,
): string {
  const { reply, contract, value, format } = input;
  const { opening, items } = splitSuccess(contract, value);
  const { callId, cause } = reply;
  const start = {
    callId,
    cause,
    outcome: { kind: "success", value: opening },
  };
  const settlement = { ...reply, outcome: { kind: "success", value: null } };
  switch (format) {
    case "jsonl":
      return encodeLines([start, ...items]) + encodeJson(settlement);
    case "sse":
      return [
        `event: start\ndata: ${encodeJson(start)}\n\n`,
        ...items.map((item) => `data: ${encodeJson(item)}\n\n`),
        `event: reply\ndata: ${encodeJson(settlement)}\n\n`,
      ].join("");
    default:
      return assertNever(format);
  }
}
