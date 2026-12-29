import { request as httpRequest } from "node:http";

import { describe, expect, it } from "vitest";

import { LIMITS } from "../../src/contracts.ts";
import { wholeLog } from "./core-calls.ts";
import {
  callPath,
  expectProblem,
  JSON_TYPE,
  listening,
  serve,
} from "./http-fixture.ts";
import { storageEngines, withStore } from "./storage-engines.ts";

const CHUNK_BYTES = 64 * 1024;
const LOOPBACK = "http://127.0.0.1/";
const CREATE = `/${callPath("create")}`;
const opened = () => {
  const [engine] = storageEngines;
  if (engine === undefined) throw new TypeError("No storage engine");
  return engine.open();
};
const kindsOf = async (store: Parameters<typeof wholeLog>[0]) =>
  (await wholeLog(store)).map(({ kind }) => kind);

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
      headers: { "content-length": String(LIMITS.requestBodyBytes + 1) },
      seen: { chunks: 0 },
    },
    {
      title: "an undeclared body just past the limit",
      headers: {},
      seen: {
        chunks: Math.floor(LIMITS.requestBodyBytes / CHUNK_BYTES) + 1,
        cancelled: true,
      },
    },
  ])("refuses $title", async ({ headers, seen }) => {
    await withStore(opened(), async (store) => {
      const { send } = serve({ store });
      const body = oversizedBody();
      await expectProblem(
        await send(CREATE.slice(1), {
          method: "POST",
          headers: { "content-type": JSON_TYPE, ...headers },
          body: body.stream,
          duplex: "half",
        }),
        { status: 413, code: "request-too-large" },
      );
      expect(body.seen).toMatchObject(seen);
      expect(await kindsOf(store)).toStrictEqual([]);
    });
  });
});

type Reply = Readonly<{ status: number; body: string; sent: number }>;

// Sends a chunked Call, without Content-Length, of `chunks` filler chunks
// around a JSON write, and stops sending once the server answers.
function sendChunked(port: number, chunks: number): Promise<Reply> {
  return new Promise((resolve, reject) => {
    let answered = false;
    let sent = 0;
    const outgoing = httpRequest(
      {
        host: "127.0.0.1",
        port,
        path: CREATE,
        method: "POST",
        headers: { "content-type": JSON_TYPE },
      },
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
    outgoing.write('{"arguments":{"type":"note","body":{"text":"');
    const next = (): void => {
      while (sent < chunks && !answered) {
        sent++;
        if (!outgoing.write("x".repeat(CHUNK_BYTES))) {
          outgoing.once("drain", next);
          return;
        }
      }
      if (!answered) outgoing.end('"}}}');
    };
    next();
  });
}

describe("BDP Node bridge", () => {
  it("streams bodies to the handler, which answers one past the limit while the client is still sending", async () => {
    await withStore(opened(), async (store) => {
      const { handle } = serve({ store, baseUrl: LOOPBACK });
      await listening({ baseUrl: LOOPBACK, handle }, async (port) => {
        const accepted = await sendChunked(port, 2);
        expect(accepted).toMatchObject({ status: 200 });
        expect(accepted.body).toContain(
          `"text":"${"x".repeat(2 * CHUNK_BYTES)}"`,
        );
        // Far more than the limit: the reply arrives before the upload ends.
        const refused = await sendChunked(port, 1024);
        expect(refused.status).toBe(413);
        expect(refused.sent).toBeLessThan(1024);
        expect(refused.body).toContain('"code":"request-too-large"');
        expect(await kindsOf(store)).toStrictEqual([
          "call-enter",
          "created",
          "call-leave",
        ]);
      });
    });
  });
});
