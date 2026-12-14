import { HTTP_STATUS } from "../contracts.ts";
import { err, ok, type Result } from "../result.ts";
import { invalid, problem } from "./responses.ts";

export type Transport = "page" | "sse" | "jsonl";

const TRANSPORTS: ReadonlyArray<string> = ["page", "sse", "jsonl"];

type MediaRange = Readonly<{ type: string; weight: number }>;

function mediaRanges(accept: string): MediaRange[] {
  return accept.split(",").map((entry) => {
    const [type = "", ...params] = entry.toLowerCase().trim().split(";");
    const weight = params
      .map((param) => param.trim())
      .find((param) => param.startsWith("q="));
    return {
      type: type.trim(),
      weight:
        weight === undefined ? 1
        : /^q=(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.test(weight) ?
          Number(weight.slice(2))
        : 0,
    };
  });
}

// A more specific media range wins, including an explicit q=0 exclusion.
function weightForJson(ranges: ReadonlyArray<MediaRange>): number {
  for (const type of ["application/json", "application/*", "*/*"]) {
    const matches = ranges.filter((range) => range.type === type);
    if (matches.length > 0)
      return Math.max(...matches.map((range) => range.weight));
  }
  return 0;
}

// A pull's pattern, carried by the `transport` header or query parameter as
// one parameter. An omitted transport is `page`, which every scope offers.
export function readTransport(
  request: Request,
  url: URL,
): Result<Transport, Response> {
  const header = request.headers.get("transport");
  const query = url.searchParams.get("transport");
  if (header !== null && query !== null && header !== query)
    return err(invalid("Conflicting transport values"));
  const explicit = header ?? query ?? "page";
  return isTransport(explicit) ?
      ok(explicit)
    : err(invalid("Unknown transport"));
}

const isTransport = (value: string): value is Transport =>
  TRANSPORTS.includes(value);

// Every read but a streamed pull answers JSON, so an Accept that excludes
// JSON is refused rather than ignored.
export function acceptJson(request: Request): Result<undefined, Response> {
  const accept = request.headers.get("accept");
  if (accept === null || weightForJson(mediaRanges(accept)) > 0)
    return ok(undefined);
  return err(
    problem(
      { code: "invalid-parameter", detail: "No acceptable representation" },
      HTTP_STATUS.NOT_ACCEPTABLE,
    ),
  );
}
