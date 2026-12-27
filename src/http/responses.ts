import { createHash } from "node:crypto";

import { type Fault, HTTP_STATUS } from "../contracts.ts";
import type { Problem } from "../contracts/calls.ts";
import type { TransferFormat } from "../contracts/model.ts";
import { isUpstreamFault } from "../errors.ts";
import { problemOf } from "../problems.ts";
import { err, ok, type Result } from "../result.ts";
import { contentType } from "./formats.ts";

const PROBLEM_MEDIA_TYPE = "application/problem+json";
const NO_STORE = "no-store";

const problemReply = (problem: Problem): Response =>
  Response.json(problem, {
    status: problem.status,
    headers: {
      "content-type": PROBLEM_MEDIA_TYPE,
      "cache-control": NO_STORE,
    },
  });

// A deliberate "up but declining, retry later".
const RETRY_AFTER_SECONDS = 5;

export function refusal(fault: Fault): Response {
  const response = problemReply(problemOf(fault));
  if (fault.code === "temporarily-unavailable")
    response.headers.set("retry-after", String(RETRY_AFTER_SECONDS));
  // A target that takes no method at all still says so.
  if (fault.code === "method-not-allowed") response.headers.set("allow", "");
  return response;
}

export const missing = (): Response => refusal({ code: "resource-not-found" });
export const unavailable = (): Response =>
  refusal({ code: "temporarily-unavailable" });

// RFC 9110 §15.5.6: a 405 names the methods its target does allow.
export function wrongMethod(allowed: ReadonlyArray<string>): Response {
  const response = refusal({ code: "method-not-allowed" });
  response.headers.set("allow", allowed.join(", "));
  return response;
}

// BDP defines no problem code for a service's own fault, so that reply is a
// plain RFC 9457 problem. A failed upstream dependency has a code.
export function serverFailure(error: unknown): Response {
  if (isUpstreamFault(error)) return refusal({ code: "upstream-failure" });
  const status = HTTP_STATUS.INTERNAL_SERVER_ERROR;
  return Response.json(
    { type: "about:blank", title: "Internal Server Error", status },
    {
      status,
      headers: {
        "content-type": PROBLEM_MEDIA_TYPE,
        "cache-control": NO_STORE,
      },
    },
  );
}

export const encodeJson = (value: unknown): string => JSON.stringify(value);
export const encodeLines = (values: ReadonlyArray<unknown>): string =>
  values.map((value) => `${JSON.stringify(value)}\n`).join("");

const etagOf = (format: TransferFormat, text: string): string =>
  `"${createHash("sha256").update(`${format}\n${text}`).digest("base64url")}"`;

// A stream's success is unknown until it ends, so there is nothing yet for a
// condition to hold against.
export const refuseConditional = (
  request: Request,
): Result<undefined, Fault> =>
  request.headers.has("if-none-match") ?
    err({
      code: "invalid-parameter",
      detail: "This read has no validator to compare",
    })
  : ok(undefined);

// Whether `If-None-Match` names the representation `tag` validates, or any
// representation at all. A GET compares weakly.
function unmodified(request: Request, tag: string): boolean {
  const condition = request.headers.get("if-none-match");
  if (condition === null) return false;
  if (condition.trim() === "*") return true;
  // An opaque tag can contain commas.
  const candidates = condition.match(/(?:W\/)?"[^"]*"/gu) ?? [];
  return candidates.some((candidate) => candidate.replace(/^W\//u, "") === tag);
}

type Document = Readonly<{
  format: TransferFormat;
  text: string;
  headers?: Readonly<Record<string, string>>;
  // Headers that identify this one observation, which no revalidation repeats.
  observed?: Readonly<Record<string, string>>;
}>;

// A finite document, with a validator over its exact bytes.
export function serveDocument(
  request: Request,
  { format, text, headers = {}, observed = {} }: Document,
): Response {
  const etag = etagOf(format, text);
  return unmodified(request, etag) ?
      new Response(null, {
        status: HTTP_STATUS.NOT_MODIFIED,
        headers: { ...headers, etag },
      })
    : new Response(text, {
        headers: {
          ...headers,
          ...observed,
          etag,
          "content-type": contentType(format),
        },
      });
}

// A document of a moment, which no cache may keep.
export const serveTransient = ({
  format,
  text,
  headers = {},
  status = HTTP_STATUS.OK,
}: Document & Readonly<{ status?: number }>): Response =>
  new Response(text, {
    status,
    headers: {
      ...headers,
      "content-type": contentType(format),
      "cache-control": NO_STORE,
    },
  });

// A body delivered as it is produced. A fault after delivery begins aborts the
// body, so a reader never mistakes the prefix for the whole.
export function serveStream(
  input: Readonly<{
    format: TransferFormat;
    chunks: AsyncGenerator<string, void>;
    headers?: Readonly<Record<string, string>>;
    reportFault: (error: unknown) => void;
    // Ends whatever the chunks are waiting for when the reader leaves.
    abandon?: () => void;
  }>,
): Response {
  const { format, chunks, headers = {}, reportFault, abandon } = input;
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await chunks.next();
        if (next.done === true) controller.close();
        else controller.enqueue(encoder.encode(next.value));
      } catch (error) {
        reportFault(error);
        controller.error(error);
      }
    },
    async cancel() {
      abandon?.();
      await chunks.return();
    },
  });
  return new Response(body, {
    headers: {
      ...headers,
      "content-type": contentType(format),
      "cache-control": NO_STORE,
    },
  });
}
