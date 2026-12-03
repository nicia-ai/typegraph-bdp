import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

import {
  AppError,
  errorMessage,
  type FaultReporter,
  reportToConsole,
} from "./errors.ts";
import { withCrossOriginHeaders } from "./http/cors.ts";
import { readCause } from "./http/input.ts";
import { malformed, problem, serverFailure } from "./http/responses.ts";

const maxBodyBytes = 1024 * 1024;

async function readBody(request: IncomingMessage): Promise<Buffer | undefined> {
  if (request.method === "GET" || request.method === "HEAD") return undefined;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    if (!Buffer.isBuffer(chunk))
      throw new AppError("internal", "Invalid HTTP input stream");
    size += chunk.length;
    if (size > maxBodyBytes)
      throw new AppError("too_large", "Request body exceeds 1 MiB");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

function toHeaders(incoming: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(incoming.headers)) {
    if (typeof value === "string") headers.set(name, value);
    else for (const entry of value ?? []) headers.append(name, entry);
  }
  return headers;
}

async function forward(
  options: Readonly<{
    incoming: IncomingMessage;
    outgoing: ServerResponse;
    origin: string;
    headers: Headers;
    handle: (request: Request) => Promise<Response>;
  }>,
): Promise<void> {
  const { incoming, outgoing, origin, headers, handle } = options;
  const target = incoming.url ?? "";
  if (
    !target.startsWith("/") ||
    target.startsWith("//") ||
    target.includes("\\") ||
    target.includes("#") ||
    /(?:^|\/)(?:\.|%2e){1,2}(?=\/|\?|$)/i.test(target.split("?")[0] ?? "")
  ) {
    throw new AppError("validation", "Invalid HTTP request target");
  }

  const controller = new AbortController();
  outgoing.once("close", () => {
    controller.abort();
  });
  const body = await readBody(incoming);
  const response = await handle(
    new Request(origin + target, {
      method: incoming.method ?? "GET",
      headers,
      ...(body === undefined ? {} : { body }),
      signal: controller.signal,
    }),
  );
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

function transportFailure(
  options: Readonly<{
    error: unknown;
    headers: Headers;
    reportFault: FaultReporter;
  }>,
): Response {
  const { error, headers, reportFault } = options;
  const causeId = readCause(headers, crypto.randomUUID()).id;
  const kind = error instanceof AppError ? error.kind : undefined;
  if (kind !== "too_large" && kind !== "validation")
    reportFault({ error, cause: causeId });
  const response =
    kind === "too_large" ?
      problem({ code: "request-too-large", detail: errorMessage(error) })
    : kind === "validation" ? malformed(errorMessage(error))
    : serverFailure(error);
  withCrossOriginHeaders(response.headers);
  response.headers.set("bdp-cause", causeId);
  response.headers.set("cache-control", "no-store");
  response.headers.set("connection", "close");
  return response;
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
      const headers = toHeaders(incoming);
      void forward({
        incoming,
        outgoing,
        origin,
        headers,
        handle: options.handle,
      })
        .catch(async (error: unknown) => {
          if (outgoing.destroyed) return;
          if (outgoing.headersSent) {
            outgoing.destroy();
            return;
          }
          await send(
            outgoing,
            transportFailure({ error, headers, reportFault }),
            incoming.method,
          );
        })
        .catch(() => outgoing.destroy());
    },
  );
}
