import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

import type { Fault } from "./contracts.ts";
import { AppError, type FaultReporter, reportToConsole } from "./errors.ts";
import { withReplyHeaders } from "./http/cors.ts";
import { refusal, serverFailure } from "./http/responses.ts";

// The body streams to the handler, which owns the body limit and stops reading
// past it. Stopping leaves the socket open so the refusal can still be sent.
function bodyOf(
  request: IncomingMessage,
): ReadableStream<Uint8Array> | undefined {
  if (request.method === "GET" || request.method === "HEAD") return undefined;
  const chunks = request.iterator({ destroyOnReturn: false });
  return new ReadableStream({
    async pull(controller) {
      const chunk: IteratorResult<unknown> = await chunks.next();
      if (chunk.done === true) controller.close();
      else if (chunk.value instanceof Uint8Array)
        controller.enqueue(chunk.value);
      else
        controller.error(new AppError("internal", "Invalid HTTP input stream"));
    },
    async cancel() {
      await chunks.return?.();
    },
  });
}

function toHeaders(incoming: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(incoming.headers)) {
    if (typeof value === "string") headers.set(name, value);
    else for (const entry of value ?? []) headers.append(name, entry);
  }
  return headers;
}

// Why a request target cannot be served. One that is not in origin form, or
// that a URL parser would rewrite, never reaches the handler, so the handler
// routes exactly the path the client sent.
function targetFault(target: string): Fault | undefined {
  if (!target.startsWith("/") || target.includes("#"))
    return {
      code: "malformed-request",
      detail: "Expected an origin-form request target",
    };
  const [path = ""] = target.split("?");
  return (
      path.startsWith("//") ||
        path.includes("\\") ||
        /\/(?:\.|%2e){1,2}(?=\/|$)/iu.test(path)
    ) ?
      {
        code: "invalid-parameter",
        detail: "The path has an empty or dot segment or a backslash",
      }
    : undefined;
}

async function forward(
  options: Readonly<{
    incoming: IncomingMessage;
    outgoing: ServerResponse;
    target: string;
    origin: string;
    headers: Headers;
    handle: (request: Request) => Promise<Response>;
  }>,
): Promise<void> {
  const { incoming, outgoing, target, origin, headers, handle } = options;
  const controller = new AbortController();
  outgoing.once("close", () => {
    controller.abort();
  });
  const body = bodyOf(incoming);
  const response = await handle(
    new Request(origin + target, {
      method: incoming.method ?? "GET",
      headers,
      ...(body === undefined ? {} : { body, duplex: "half" }),
      signal: controller.signal,
    }),
  );
  // Discard a body the handler left unread rather than close on it: a client
  // still uploading would meet a reset before it could read the reply. The
  // request timeout bounds how long it may keep sending.
  if (!incoming.complete) incoming.resume();
  await send(outgoing, response, incoming.method);
}

async function send(
  outgoing: ServerResponse,
  response: Response,
  method: string | undefined,
): Promise<void> {
  outgoing.writeHead(response.status, Object.fromEntries(response.headers));
  if (response.body === null || method === "HEAD") {
    outgoing.end();
    return;
  }
  await pipeline(Readable.from(response.body), outgoing);
}

// A reply the transport makes itself carries the headers every reply does, is
// never cached, and ends the connection.
function transportReply(response: Response): Response {
  withReplyHeaders(response.headers);
  response.headers.set("cache-control", "no-store");
  response.headers.set("connection", "close");
  return response;
}

// An invalid target is refused before the handler runs. A fault escaping the
// handler is reported and answered 500, unless its reply has already begun.
async function answer(
  options: Readonly<{
    incoming: IncomingMessage;
    outgoing: ServerResponse;
    origin: string;
    handle: (request: Request) => Promise<Response>;
    reportFault: FaultReporter;
  }>,
): Promise<void> {
  const { incoming, outgoing, reportFault } = options;
  const headers = toHeaders(incoming);
  const target = incoming.url ?? "";
  const fault = targetFault(target);
  if (fault !== undefined) {
    await send(outgoing, transportReply(refusal(fault)), incoming.method);
    return;
  }
  try {
    await forward({ ...options, target, headers });
  } catch (error) {
    if (outgoing.destroyed) return;
    // The handler reports a body that fails after its headers went out; the
    // reply is cut off, so the reader sees no completion framing and never
    // mistakes the prefix for the whole.
    if (outgoing.headersSent) {
      outgoing.destroy();
      return;
    }
    reportFault({ error, cause: crypto.randomUUID() });
    await send(outgoing, transportReply(serverFailure(error)), incoming.method);
  }
}

export function createNodeServer(
  options: Readonly<{
    baseUrl: string;
    handle: (request: Request) => Promise<Response>;
    reportFault?: FaultReporter;
  }>,
): ReturnType<typeof createServer> {
  const { reportFault = reportToConsole } = options;
  const origin = new URL(options.baseUrl).origin;
  return createServer(
    { requestTimeout: 30_000, headersTimeout: 10_000 },
    (incoming, outgoing) => {
      void answer({
        incoming,
        outgoing,
        origin,
        handle: options.handle,
        reportFault,
      }).catch(() => outgoing.destroy());
    },
  );
}
