import { AppError, type FaultReport, reportToConsole } from "./errors.ts";
import { withReplyHeaders } from "./http/cors.ts";
import { type Cause, readCause } from "./http/input.ts";
import { serverFailure } from "./http/responses.ts";

// What both Workers do outside the BDP handler: answer the replies they make
// themselves the way the handler answers its own.

// The cause of a request the handler has not read: the caller's when it is
// well formed, and otherwise a minted one, refusing the caller's.
export function causeOf(request: Request): Cause {
  return readCause(request.headers, crypto.randomUUID());
}

// A reply a Worker makes itself carries the headers the handler puts on its own.
export function workerReply(response: Response, cause: string): Response {
  withReplyHeaders(response.headers, cause);
  return response;
}

// A fault is reported and answered like the handler's own: a 500 problem
// without detail.
export function faultReply(report: FaultReport): Response {
  reportToConsole(report);
  return workerReply(serverFailure(report.error), report.cause);
}

// Cloudflare compresses a reply the client accepts compressed and then weakens
// its ETag, which BDP requires to be the quoted revision. `no-transform` keeps
// the reply as the handler wrote it.
function untransformed(response: Response): Response {
  const reply = new Response(response.body, response);
  reply.headers.append("cache-control", "no-transform");
  return reply;
}

// workerd closes the client's connection when a reply leaves before the
// request body has been read, so a client still uploading a refused body sees
// a reset instead of the refusal. The Worker keeps the body: what it serves
// reads it through a stream whose cancellation leaves the body open, and the
// Worker reads the rest, keeping none of it, before it replies.
type HeldBody = Readonly<{ served: Request; finish: () => Promise<void> }>;

function holdBody(request: Request): HeldBody {
  if (request.body === null)
    return { served: request, finish: () => Promise.resolve() };
  const reader = request.body.getReader();
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const chunk = await reader.read();
        if (chunk.done) controller.close();
        else if (chunk.value instanceof Uint8Array)
          controller.enqueue(chunk.value);
        else
          throw new AppError("internal", "A request body chunk is not bytes");
      },
    },
    { highWaterMark: 0 },
  );
  const finish = async (): Promise<void> => {
    while (!(await reader.read()).done);
  };
  return { served: new Request(request, { body }), finish };
}

// A Worker's fetch handler: every reply leaves untransformed, after the request
// body has been read, and a fault escaping `serve` is answered as one.
export async function serveWorker(
  request: Request,
  serve: (served: Request) => Promise<Response>,
): Promise<Response> {
  const { served, finish } = holdBody(request);
  try {
    const response = await serve(served);
    await finish();
    return untransformed(response);
  } catch (error) {
    return untransformed(faultReply({ error, cause: causeOf(request).id }));
  }
}
