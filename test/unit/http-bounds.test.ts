import { request as httpRequest } from "node:http";

import { describe, expect, it, vi } from "vitest";

import { LIMITS } from "../../src/contracts.ts";
import { ok } from "../../src/result.ts";
import type { BdpStore } from "../../src/store.ts";
import { expectProblem } from "./conformance-wire.ts";
import { listening, serve } from "./http-fixture.ts";

const CHUNK_BYTES = 64 * 1024;
const LOOPBACK = "http://127.0.0.1/";
const ref = {
  kind: "committed",
  ref: { id: "item", rev: "r1" },
  transaction: "tx-1",
} as const;

function stubStore() {
  return {
    get: vi.fn<BdpStore["get"]>(),
    put: vi.fn<BdpStore["put"]>().mockResolvedValue(ok(ref)),
    delete: vi.fn<BdpStore["delete"]>(),
  };
}

// A body four times the limit, in filler chunks, that records how many chunks
// were pulled and whether the reader gave up on it.
function oversizedBody() {
  const total = (4 * LIMITS.requestBodyBytes) / CHUNK_BYTES;
  const seen = { chunks: 0, cancelled: false };
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        seen.chunks++;
        controller.enqueue(new Uint8Array(CHUNK_BYTES).fill(0x20));
        if (seen.chunks === total) controller.close();
      },
      cancel() {
        seen.cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return { seen, stream };
}

describe("BDP HTTP request bounds", () => {
  it.each([
    {
      title: "a body declared over the limit before reading a byte of it",
      method: "PUT",
      headers: { "content-length": String(LIMITS.requestBodyBytes + 1) },
      refusal: { status: 413, code: "request-too-large" },
      seen: { chunks: 0 },
    },
    {
      title: "an undeclared body just past the limit",
      method: "PUT",
      headers: {},
      refusal: { status: 413, code: "request-too-large" },
      seen: {
        chunks: Math.floor(LIMITS.requestBodyBytes / CHUNK_BYTES) + 1,
        cancelled: true,
      },
    },
    {
      title: "a DELETE body after its first chunk",
      method: "DELETE",
      headers: {},
      refusal: { status: 400, code: "malformed-request" },
      seen: { chunks: 1, cancelled: true },
    },
  ])("refuses $title", async ({ method, headers, refusal, seen }) => {
    const service = stubStore();
    const { send } = await serve({ service });
    const body = oversizedBody();
    await expectProblem(
      await send("item", {
        method,
        headers,
        body: body.stream,
        duplex: "half",
      }),
      refusal,
    );
    expect(body.seen).toMatchObject(seen);
    expect(service.put).not.toHaveBeenCalled();
    expect(service.delete).not.toHaveBeenCalled();
  });
});

type Reply = Readonly<{ status: number; body: string; sent: number }>;

// Sends a chunked PUT, without Content-Length, of `chunks` filler chunks
// around a JSON write, and stops sending once the server answers.
function sendChunked(port: number, chunks: number): Promise<Reply> {
  return new Promise((resolve, reject) => {
    let answered = false;
    let sent = 0;
    const outgoing = httpRequest(
      { host: "127.0.0.1", port, path: "/item", method: "PUT" },
      (incoming) => {
        answered = true;
        let body = "";
        incoming.setEncoding("utf8");
        incoming.on("data", (text: string) => (body += text));
        incoming.on("end", () => {
          outgoing.destroy();
          resolve({
            status: incoming.statusCode ?? 0,
            body,
            sent,
          });
        });
      },
    );
    outgoing.on("error", (error) => {
      if (!answered) reject(error);
    });
    outgoing.write('{"type":"note","body":"');
    const next = (): void => {
      while (sent < chunks && !answered) {
        sent++;
        if (!outgoing.write("x".repeat(CHUNK_BYTES))) {
          outgoing.once("drain", next);
          return;
        }
      }
      if (!answered) outgoing.end('"}');
    };
    next();
  });
}

describe("BDP Node bridge", () => {
  it("streams bodies to the handler, which answers one past the limit while the client is still sending", async () => {
    const service = stubStore();
    const { handle } = await serve({ service, baseUrl: LOOPBACK });
    await listening({ baseUrl: LOOPBACK, handle }, async (port) => {
      const accepted = await sendChunked(port, 2);
      expect(accepted).toMatchObject({ status: 200 });
      expect(service.put).toHaveBeenCalledWith(
        expect.objectContaining({
          resource: { type: "note", body: "x".repeat(2 * CHUNK_BYTES) },
        }),
      );
      // Far more than the limit: the reply arrives before the upload ends.
      const refused = await sendChunked(port, 1024);
      expect(refused.status).toBe(413);
      expect(refused.sent).toBeLessThan(1024);
      expect(refused.body).toContain('"code":"request-too-large"');
      expect(service.put).toHaveBeenCalledTimes(1);
    });
  });
});
