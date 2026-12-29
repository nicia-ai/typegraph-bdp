import type { Fault, PageLimit } from "../contracts.ts";
import { LIMITS, pageLimitSchema } from "../contracts.ts";
import { invalid } from "../domain/fault.ts";
import { ok, type Result } from "../result.ts";

// The controls every route shares. No other name can start with the prefix.
export const CONTROL_PREFIX = "bdp-";
export const FORMAT_CONTROL = "bdp-format";
export const PAGE_SIZE_CONTROL = "bdp-page-size";
// The arguments of a GET Call as one JSON object.
export const ARGUMENTS_CONTROL = "bdp-args";

export type Pairs = ReadonlyArray<readonly [name: string, value: string]>;

// A raw query, split before either side of a pair is decoded, once. An
// intrinsic reads `+` as itself, and a Call reads it as a form does.
export function readPairs(
  search: string,
  plus: "literal" | "space",
): Result<Pairs, Fault> {
  const pairs: [string, string][] = [];
  for (const part of search.replace(/^\?/u, "").split("&")) {
    if (part === "") continue;
    const split = part.indexOf("=");
    const sides =
      split < 0 ? [part, ""] : [part.slice(0, split), part.slice(split + 1)];
    try {
      const [name = "", value = ""] = sides.map((side) =>
        decodeURIComponent(plus === "space" ? side.replaceAll("+", " ") : side),
      );
      pairs.push([name, value]);
    } catch (error) {
      if (!(error instanceof URIError)) throw error;
      return invalid("The query is not percent-encoded UTF-8");
    }
  }
  return ok(pairs);
}

export const encodePairs = (pairs: Pairs): string =>
  pairs
    .map((pair) => pair.map((side) => encodeURIComponent(side)).join("="))
    .join("&");

// Takes one control out of the pairs a route goes on to read.
export function takeControl(
  pairs: Pairs,
  control: string,
): Result<Readonly<{ value: string | undefined; rest: Pairs }>, Fault> {
  const [only, other] = pairs.filter(([name]) => name === control);
  return other === undefined ?
      ok({
        value: only?.[1],
        rest: pairs.filter(([name]) => name !== control),
      })
    : invalid(`Repeated query parameter: ${control}`);
}

// The query parameters a route defines. An unknown or repeated one is refused,
// never ignored.
export function readQuery<Name extends string>(
  pairs: Pairs,
  names: ReadonlyArray<Name>,
): Result<Partial<Readonly<Record<Name, string>>>, Fault> {
  const found: Partial<Record<Name, string>> = {};
  for (const [name, value] of pairs) {
    const known = names.find((candidate) => candidate === name);
    if (known === undefined) return invalid(`Unknown query parameter: ${name}`);
    if (found[known] !== undefined)
      return invalid(`Repeated query parameter: ${name}`);
    found[known] = value;
  }
  return ok(found);
}

const DECIMAL = /^[0-9]+$/u;

export function readPosition(
  name: string,
  raw: string | undefined,
): Result<number | undefined, Fault> {
  if (raw === undefined) return ok(undefined);
  const value = Number(raw);
  return DECIMAL.test(raw) && Number.isSafeInteger(value) ?
      ok(value)
    : invalid(`${name} must be a nonnegative integer`);
}

// A bound of any size means the same as the largest one that can matter.
export function readCount(
  name: string,
  raw: string | undefined,
): Result<number | undefined, Fault> {
  if (raw === undefined) return ok(undefined);
  return DECIMAL.test(raw) ?
      ok(Math.min(Number(raw), Number.MAX_SAFE_INTEGER))
    : invalid(`${name} must be a nonnegative integer`);
}

export function readPositive(
  name: string,
  raw: string | undefined,
): Result<number | undefined, Fault> {
  const count = readCount(name, raw);
  return count.ok && count.value !== 0 ?
      count
    : invalid(`${name} must be a positive integer`);
}

// A window never exceeds the advertised maximum, which also fills an omitted
// limit.
export const windowOf = (limit: number | undefined): PageLimit =>
  pageLimitSchema.parse(
    Math.min(limit ?? LIMITS.pageMaximum, LIMITS.pageMaximum),
  );

export function readFlag(
  name: string,
  raw: string | undefined,
): Result<boolean, Fault> {
  return (
    raw === undefined || raw === "false" ? ok(false)
    : raw === "true" ? ok(true)
    : invalid(`${name} must be true or false`)
  );
}
