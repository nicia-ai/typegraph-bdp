import type { Fault } from "../contracts.ts";
import { AppError } from "../errors.ts";
import { err, ok, type Result } from "../result.ts";
import { malformed } from "./query.ts";

// Request bodies are read here and nowhere else, so every body the handler
// reads, on any runtime, is held to a limit.

type BodyReader = ReadableStreamDefaultReader<unknown>;

// The next chunk of a request body, or undefined at its end.
async function nextChunk(reader: BodyReader): Promise<Uint8Array | undefined> {
  const chunk: Awaited<ReturnType<BodyReader["read"]>> = await reader.read();
  if (chunk.done) return undefined;
  if (chunk.value instanceof Uint8Array) return chunk.value;
  throw new AppError("internal", "A request body chunk is not bytes");
}

// The body as text, refused once it passes the limit: by its declared length
// before any byte is read, or by counting the bytes as they arrive.
export async function readText(
  request: Request,
  maximumBytes: number,
): Promise<Result<string, Fault>> {
  const tooLarge = err<Fault>({
    code: "request-too-large",
    detail: `Request body exceeds ${String(maximumBytes)} bytes`,
  });
  const declared = request.headers.get("content-length");
  if (declared !== null && Number(declared) > maximumBytes) return tooLarge;
  if (request.body === null) return ok("");
  const reader: BodyReader = request.body.getReader();
  const decoder = new TextDecoder("utf-8", {
    fatal: true,
    ignoreBOM: false,
  });
  let size = 0;
  let text = "";
  try {
    for (;;) {
      const value = await nextChunk(reader);
      if (value === undefined) return ok(text + decoder.decode());
      size += value.byteLength;
      if (size > maximumBytes) {
        await reader.cancel();
        return tooLarge;
      }
      text += decoder.decode(value, { stream: true });
    }
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    await reader.cancel().catch(() => undefined);
    return malformed("The request body is not complete UTF-8");
  }
}

// The records of a JSON Lines body. Every one of them ends in a line feed.
export function linesOf(text: string): Result<ReadonlyArray<string>, Fault> {
  if (text === "") return ok([]);
  if (!text.endsWith("\n"))
    return malformed("The last line does not end in a line feed");
  const lines = text.slice(0, -1).split("\n");
  const blank = lines.findIndex((line) => line.trim() === "");
  return blank < 0 ? ok(lines) : malformed(`Line ${blank + 1} is blank`);
}
