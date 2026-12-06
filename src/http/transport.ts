import { HTTP_STATUS } from "../contracts.ts";
import { err, ok, type Result } from "../result.ts";
import { invalid, problem } from "./responses.ts";

export type Transport = "page" | "sse" | "jsonl";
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

export function readTransport(
  request: Request,
  url: URL,
): Result<Transport, Response> {
  const header = request.headers.get("format");
  const query = url.searchParams.get("format");
  if (header !== null && query !== null && header !== query)
    return err(invalid("Conflicting format values"));
  const explicit = header ?? query;
  if (
    explicit !== null &&
    explicit !== "page" &&
    explicit !== "sse" &&
    explicit !== "jsonl"
  ) {
    return err(invalid("Unknown read format"));
  }
  if (explicit === "sse" || explicit === "jsonl") return ok(explicit);
  const accept = request.headers.get("accept");
  if (accept === null) return ok("page");
  const ranges = mediaRanges(accept);
  // Page is the only offered encoding. Prefer it whenever the client accepts it.
  if (weightForJson(ranges) > 0) return ok("page");
  if (explicit === null) {
    const stream = ranges
      .filter(
        ({ type, weight }) =>
          weight > 0 &&
          (type === "application/jsonl" || type === "text/event-stream"),
      )
      .toSorted((left, right) => right.weight - left.weight)[0];
    if (stream !== undefined)
      return ok(stream.type === "application/jsonl" ? "jsonl" : "sse");
  }
  return err(
    problem(
      { code: "invalid-parameter", detail: "No acceptable representation" },
      HTTP_STATUS.NOT_ACCEPTABLE,
    ),
  );
}
