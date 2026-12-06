import { LIMITS } from "../contracts.ts";
import { AppError } from "../errors.ts";
import { err, ok } from "../result.ts";
import type { Input } from "./input.ts";
import { malformed, problem } from "./responses.ts";

// Request bodies are read here and nowhere else, so every body the handler
// reads, on any runtime, is held to one limit.

const bodyTooLarge = (): Response =>
  problem({
    code: "request-too-large",
    detail: `Request body exceeds ${String(LIMITS.requestBodyBytes)} bytes`,
  });

type BodyReader = ReadableStreamDefaultReader<unknown>;

// The next chunk of a request body, or undefined at its end.
async function nextChunk(reader: BodyReader): Promise<Uint8Array | undefined> {
  const chunk: Awaited<ReturnType<BodyReader["read"]>> = await reader.read();
  if (chunk.done) return undefined;
  if (chunk.value instanceof Uint8Array) return chunk.value;
  throw new AppError("internal", "A request body chunk is not bytes");
}

// The body as text, refused once it passes the body limit: by its declared
// length before any byte is read, or by counting the bytes as they arrive.
export async function readBodyText(request: Request): Promise<Input<string>> {
  const declared = request.headers.get("content-length");
  if (declared !== null && Number(declared) > LIMITS.requestBodyBytes)
    return err(bodyTooLarge());
  if (request.body === null) return ok("");
  const reader: BodyReader = request.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = "";
  for (;;) {
    const value = await nextChunk(reader);
    if (value === undefined) return ok(text + decoder.decode());
    size += value.byteLength;
    if (size > LIMITS.requestBodyBytes) {
      await reader.cancel();
      return err(bodyTooLarge());
    }
    text += decoder.decode(value, { stream: true });
  }
}

// Whether the request carries any body byte, reading no further than the first.
export async function refuseBody(
  request: Request,
  detail: string,
): Promise<Input<undefined>> {
  if (request.body === null) return ok(undefined);
  const reader: BodyReader = request.body.getReader();
  for (;;) {
    const value = await nextChunk(reader);
    if (value === undefined) return ok(undefined);
    if (value.byteLength > 0) {
      await reader.cancel();
      return err(malformed(detail));
    }
  }
}
