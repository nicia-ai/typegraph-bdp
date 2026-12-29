import type { Fault, PageLimit } from "../contracts.ts";
import { TRANSFER_FORMATS, type TransferFormat } from "../contracts/model.ts";
import { invalid } from "../domain/fault.ts";
import { err, ok, type Result } from "../result.ts";
import { PAGE_SIZE_CONTROL, readPositive, windowOf } from "./query.ts";

type Media = Readonly<{
  type: string;
  parameters: Readonly<Record<string, string>>;
}>;
const JSON_MEDIA = "application/json";
const MEDIA = {
  json: { type: JSON_MEDIA, parameters: {} },
  markdown: { type: "text/markdown", parameters: { charset: "utf-8" } },
  page: { type: JSON_MEDIA, parameters: { bdp: "page" } },
  jsonl: { type: "application/jsonl", parameters: {} },
  sse: { type: "text/event-stream", parameters: {} },
} as const satisfies Readonly<Record<TransferFormat, Media>>;

export const contentType = (format: TransferFormat): string => {
  const { type, parameters } = MEDIA[format];
  return [
    type,
    ...Object.entries(parameters).map(([name, value]) => `${name}=${value}`),
  ].join(format === "page" ? ";" : "; ");
};

// What a request says it can take: its `Accept`, or the one format it names,
// which stands in place of everything else.
export type Preference = Readonly<{
  accept: string | null;
  named?: Readonly<{ format: TransferFormat; by: "url" | "request" }>;
}>;

type MediaRange = Media & Readonly<{ quality: number }>;

const QUALITY = /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/u;

const mediaRanges = (accept: string): ReadonlyArray<MediaRange> =>
  accept.split(",").map((entry) => {
    const [type = "", ...rest] = entry
      .toLowerCase()
      .split(";")
      .map((part) => part.trim());
    const { q = "1", ...parameters } = Object.fromEntries(
      rest.map((part) => {
        const [name = "", value = ""] = part.split("=");
        return [name.trim(), value.trim().replaceAll(/^"|"$/gu, "")] as const;
      }),
    );
    return { type, parameters, quality: QUALITY.test(q) ? Number(q) : 0 };
  });

// How closely a range names an offer, or nothing where it does not cover it.
// Every offer is UTF-8, so a range may say so of any.
function specificity(range: MediaRange, format: TransferFormat): number {
  const { type, parameters } = MEDIA[format];
  const offered: Readonly<Record<string, string>> = {
    charset: "utf-8",
    ...parameters,
  };
  const named = Object.entries(range.parameters);
  if (named.some(([name, value]) => offered[name] !== value)) return 0;
  const [family = ""] = type.split("/");
  return (
    range.type === type ? 3 + named.length
    : range.type === `${family}/*` ? 2
    : range.type === "*/*" ? 1
    : 0
  );
}

const namesPage = ({ type, parameters }: MediaRange): boolean =>
  type === JSON_MEDIA && parameters["bdp"] === "page";

// The most specific range decides, so an exclusion overrides a wildcard. Only a
// range that names the page format opts in to it, unless pages are all there is.
function qualityOf(
  ranges: ReadonlyArray<MediaRange>,
  format: TransferFormat,
  route: "initial" | "continuation",
): number {
  const considered =
    format === "page" && route === "initial" ?
      ranges.filter(namesPage)
    : ranges;
  const matches = considered
    .map((range) => ({
      quality: range.quality,
      rank: specificity(range, format),
    }))
    .filter(({ rank }) => rank > 0);
  const best = Math.max(0, ...matches.map(({ rank }) => rank));
  return Math.max(
    0,
    ...matches
      .filter(({ rank }) => rank === best)
      .map(({ quality }) => quality),
  );
}

export type Offers = Readonly<{
  formats: ReadonlyArray<TransferFormat>;
  // What a request without an `Accept` gets, if not the first offer.
  byDefault?: TransferFormat;
}>;

// The offer a request prefers, ties going to a page it named and then to the
// earlier offer. A request that excludes every offer is refused.
export function negotiate(
  { accept, named }: Preference,
  { formats, byDefault = formats[0] }: Offers,
  route: "initial" | "continuation" = "initial",
): Result<TransferFormat, Fault> {
  const refused = err<Fault>({
    code: "not-acceptable",
    detail: `Acceptable: ${formats.map(contentType).join(", ")}`,
  });
  if (named !== undefined)
    return formats.includes(named.format) ? ok(named.format) : refused;
  if (accept === null) return byDefault === undefined ? refused : ok(byDefault);
  const ranges = mediaRanges(accept);
  const ordered =
    route === "continuation" ? formats : (
      formats.toSorted(
        (left, right) => Number(right === "page") - Number(left === "page"),
      )
    );
  let chosen: Readonly<{ format: TransferFormat; quality: number }> | undefined;
  for (const format of ordered) {
    const quality = qualityOf(ranges, format, route);
    if (quality > (chosen?.quality ?? 0)) chosen = { format, quality };
  }
  return chosen === undefined ? refused : ok(chosen.format);
}

// Whether the `Accept` beside a body's `outputFormat` admits what it asks for.
export const mirrors = (
  accept: string | null,
  format: TransferFormat,
): boolean =>
  accept === null ||
  accept.trim() === "*/*" ||
  qualityOf(mediaRanges(accept), format, "initial") > 0;

export type PageFormat = Extract<TransferFormat, "page" | "markdown">;
export type Delivery =
  | Readonly<{ kind: "paged"; format: PageFormat; size: PageLimit }>
  | Readonly<{ kind: "whole"; format: TransferFormat }>;

const paged = (format: PageFormat, size: number | undefined): Delivery => ({
  kind: "paged",
  format,
  size: windowOf(size),
});

export type CollectionOffers = Readonly<{
  formats: ReadonlyArray<TransferFormat>;
  // Whether Markdown is the whole collection or one page of it.
  markdown?: "paged" | "whole";
}>;

// How an intrinsic collection is delivered. Asking for a size without naming a
// format asks for a page a person can read.
export function collectionDelivery(
  preference: Preference,
  input: CollectionOffers & Readonly<{ size: string | undefined }>,
): Result<Delivery, Fault> {
  const { formats, markdown } = input;
  const format = negotiate(preference, {
    formats,
    ...(input.size === undefined || !formats.includes("page") ?
      {}
    : { byDefault: "markdown" }),
  });
  if (!format.ok) return format;
  const size = readPositive(PAGE_SIZE_CONTROL, input.size);
  if (!size.ok) return size;
  if (format.value === "page") return ok(paged("page", size.value));
  if (
    format.value === "markdown" &&
    (markdown === "paged" || size.value !== undefined)
  )
    return ok(paged("markdown", size.value));
  return size.value === undefined ?
      ok({ kind: "whole", format: format.value })
    : invalid(`${PAGE_SIZE_CONTROL} applies only to a page`);
}

const asksForMarkdown = ({ accept, named }: Preference): boolean =>
  named === undefined ?
    accept !== null &&
    mediaRanges(accept).some(
      ({ type, quality }) => type === MEDIA.markdown.type && quality > 0,
    )
  : named.format === "markdown";

// How a Call is delivered, once its contract says what it can be delivered as.
export function callDelivery(
  preference: Preference,
  input: Readonly<{
    formats: ReadonlyArray<TransferFormat>;
    size: string | undefined;
  }>,
): Result<Delivery, Fault> {
  const { formats } = input;
  const format = negotiate(preference, { formats });
  if (!format.ok) return format;
  const size = readPositive(PAGE_SIZE_CONTROL, input.size);
  if (!size.ok) return size;
  if (format.value === "page") return ok(paged("page", size.value));
  if (size.value === undefined)
    return ok({ kind: "whole", format: format.value });
  return (
      format.value === "markdown" &&
        formats.includes("page") &&
        asksForMarkdown(preference)
    ) ?
      ok(paged("markdown", size.value))
    : invalid(
        `${PAGE_SIZE_CONTROL} needs a page or Markdown asked for by name`,
      );
}

// The format a GET names in its URL, for a browser that cannot set `Accept`.
export function readNamedFormat(name: string): Result<TransferFormat, Fault> {
  if (name === "") return invalid("The format must be named");
  const format = TRANSFER_FORMATS.find((candidate) => candidate === name);
  return format === undefined ?
      err({ code: "not-acceptable", detail: `Unknown format: ${name}` })
    : ok(format);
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
    (candidate) => MEDIA[candidate].type === declared,
  );
  return format === undefined ?
      err({
        code: "unsupported-media-type",
        detail: `Expected ${accepted.map((candidate) => MEDIA[candidate].type).join(" or ")}`,
      })
    : ok(format);
}
