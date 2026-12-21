import type { Fault, PageLimit } from "../contracts.ts";
import { LIMITS, pageLimitSchema } from "../contracts.ts";
import { err, ok, type Result } from "../result.ts";

export const invalid = (detail: string): Result<never, Fault> =>
  err({ code: "invalid-parameter", detail });
export const malformed = (detail: string): Result<never, Fault> =>
  err({ code: "malformed-request", detail });

// The query parameters a route defines, each decoded once. An unknown or
// repeated one is refused, never ignored.
export function readQuery<Name extends string>(
  url: URL,
  names: ReadonlyArray<Name>,
): Result<Partial<Readonly<Record<Name, string>>>, Fault> {
  try {
    decodeURIComponent(url.search);
  } catch {
    return malformed("The query contains invalid percent-encoding");
  }
  const found: Partial<Record<Name, string>> = {};
  for (const [name, value] of url.searchParams) {
    const known = names.find((candidate) => candidate === name);
    if (known === undefined) return invalid(`Unknown query parameter: ${name}`);
    if (found[known] !== undefined)
      return invalid(`Repeated query parameter: ${name}`);
    found[known] = value;
  }
  return ok(found);
}

export function readPosition(
  name: string,
  raw: string | undefined,
): Result<number | undefined, Fault> {
  if (raw === undefined) return ok(undefined);
  const value = Number(raw);
  return /^[0-9]+$/u.test(raw) && Number.isSafeInteger(value) ?
      ok(value)
    : invalid(`${name} must be a nonnegative integer`);
}

export function readLimit(
  raw: string | undefined,
): Result<number | undefined, Fault> {
  const limit = readPosition("limit", raw);
  return limit.ok && limit.value !== 0 ?
      limit
    : invalid("limit must be a positive integer");
}

// The number of items one page delivers, or nothing for the ordinary framing.
export function readPageSize(
  raw: string | undefined,
): Result<number | undefined, Fault> {
  const size = readPosition("pageSize", raw);
  return size.ok && size.value !== 0 ?
      ok(size.value === undefined ? undefined : windowOf(size.value))
    : invalid("pageSize must be a positive integer");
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
