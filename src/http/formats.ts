import type { Fault } from "../contracts.ts";
import type { TransferFormat } from "../contracts/model.ts";
import { err, ok, type Result } from "../result.ts";

const MEDIA_TYPES = {
  json: "application/json",
  jsonl: "application/jsonl",
  markdown: "text/markdown",
  sse: "text/event-stream",
} as const satisfies Readonly<Record<TransferFormat, string>>;

export const CONTENT_TYPES = {
  ...MEDIA_TYPES,
  markdown: `${MEDIA_TYPES.markdown}; charset=utf-8`,
} as const satisfies Readonly<Record<TransferFormat, string>>;

type MediaRange = Readonly<{ type: string; quality: number }>;

const QUALITY = /^q=(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/u;

function mediaRanges(accept: string): ReadonlyArray<MediaRange> {
  return accept.split(",").map((entry) => {
    const [type = "", ...parameters] = entry
      .toLowerCase()
      .split(";")
      .map((part) => part.trim());
    const quality = parameters.find((part) => part.startsWith("q="));
    return {
      type,
      quality:
        quality === undefined ? 1
        : QUALITY.test(quality) ? Number(quality.slice(2))
        : 0,
    };
  });
}

// A more specific media range wins, including an explicit q=0 exclusion.
function qualityOf(ranges: ReadonlyArray<MediaRange>, media: string): number {
  const [family = ""] = media.split("/");
  for (const type of [media, `${family}/*`, "*/*"]) {
    const matches = ranges.filter((range) => range.type === type);
    if (matches.length > 0)
      return Math.max(...matches.map((range) => range.quality));
  }
  return 0;
}

// The offer a request prefers, ties going to the earlier one. Without an
// `Accept` it is the route's default, and an `Accept` that excludes every
// offer is refused rather than ignored.
export function negotiate(
  request: Request,
  offers: readonly [TransferFormat, ...ReadonlyArray<TransferFormat>],
  byDefault: TransferFormat = offers[0],
): Result<TransferFormat, Fault> {
  const accept = request.headers.get("accept");
  if (accept === null) return ok(byDefault);
  const ranges = mediaRanges(accept);
  let chosen: Readonly<{ format: TransferFormat; quality: number }> | undefined;
  for (const format of offers) {
    const quality = qualityOf(ranges, MEDIA_TYPES[format]);
    if (quality > (chosen?.quality ?? 0)) chosen = { format, quality };
  }
  return chosen === undefined ?
      err({
        code: "not-acceptable",
        detail: `Acceptable: ${offers.map((format) => MEDIA_TYPES[format]).join(", ")}`,
      })
    : ok(chosen.format);
}

// The format a request body declares, if it is one of those a route takes.
export function requestFormat(
  request: Request,
  accepted: ReadonlyArray<TransferFormat>,
): Result<TransferFormat, Fault> {
  const declared = request.headers
    .get("content-type")
    ?.split(";")[0]
    ?.trim()
    .toLowerCase();
  const format = accepted.find(
    (candidate) => MEDIA_TYPES[candidate] === declared,
  );
  return format === undefined ?
      err({
        code: "unsupported-media-type",
        detail: `Expected ${accepted.map((candidate) => MEDIA_TYPES[candidate]).join(" or ")}`,
      })
    : ok(format);
}
