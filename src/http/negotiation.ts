import { err, ok, type Result } from "../result.ts";
import { problem } from "./responses.ts";

export const JSON_MEDIA_TYPE = "application/json";
export const JSONL_MEDIA_TYPE = "application/jsonl";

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
function weightFor(ranges: ReadonlyArray<MediaRange>, media: string): number {
  const [family = ""] = media.split("/");
  for (const type of [media, `${family}/*`, "*/*"]) {
    const matches = ranges.filter((range) => range.type === type);
    if (matches.length > 0)
      return Math.max(...matches.map((range) => range.weight));
  }
  return 0;
}

// The most preferred of the offered media types the request accepts, ties
// going to the earlier offer. A missing Accept takes the first offer, and an
// Accept that excludes every offer is refused rather than ignored.
export function negotiate(
  request: Request,
  offered: readonly [string, ...string[]],
): Result<string, Response> {
  const accept = request.headers.get("accept");
  if (accept === null) return ok(offered[0]);
  const ranges = mediaRanges(accept);
  let chosen: Readonly<{ media: string; weight: number }> | undefined;
  for (const media of offered) {
    const weight = weightFor(ranges, media);
    if (weight > (chosen?.weight ?? 0)) chosen = { media, weight };
  }
  return chosen === undefined ?
      err(
        problem({
          code: "not-acceptable",
          detail: `Acceptable: ${offered.join(", ")}`,
        }),
      )
    : ok(chosen.media);
}
