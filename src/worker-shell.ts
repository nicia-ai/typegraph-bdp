import { AppError, type FaultReport, reportToConsole } from "./errors.ts";
import { preflight, withReplyHeaders } from "./http/cors.ts";
import { serverFailure } from "./http/responses.ts";

// What both Workers do outside the BDP handler.

// A fault is reported and answered like the handler's own: a 500 problem
// without detail.
export function faultReply(report: FaultReport): Response {
  reportToConsole(report);
  return serverFailure(report.error);
}

// Every reply carries the headers the handler puts on its own. Cloudflare
// compresses a reply the client accepts compressed, weakens its ETag and buffers
// an event stream. `no-transform` keeps the reply as it was written.
function sent(response: Response): Response {
  const reply = new Response(response.body, response);
  withReplyHeaders(reply.headers);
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

// A Worker's fetch handler. Preflights carry no credentials and wait on nothing,
// so they are answered here. Every other reply leaves after the request body has
// been read, and a fault escaping `serve` is answered as one.
export async function serveWorker(
  request: Request,
  serve: (served: Request) => Promise<Response>,
): Promise<Response> {
  if (request.method === "OPTIONS") return sent(preflight());
  const { served, finish } = holdBody(request);
  try {
    const response = await serve(served);
    await finish();
    return sent(response);
  } catch (error) {
    return sent(faultReply({ error, cause: crypto.randomUUID() }));
  }
}
