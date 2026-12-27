import type { z } from "zod";

import { LIMITS } from "./contracts.ts";
import { ValidationError } from "./errors.ts";
import type { Result } from "./result.ts";
import { err, ok } from "./result.ts";

const ROOT_PATH_LABEL = "(root)";

export const NUMBER_PRECISION_ERROR =
  "The JSON number cannot round-trip at the provider's supported precision";
export const NESTING_DEPTH_ERROR = `JSON nests more than ${String(LIMITS.jsonDepth)} arrays or objects deep`;

// JSON has decimal literals. Compare their significant digits and base-ten
// exponent so spellings like 1.00, 10e-1 and 1 denote the same wire value.
function decimalValue(token: string): string {
  const [mantissa = "", exponent] = token.toLowerCase().split("e");
  const [integer = "", fraction = ""] = mantissa.replace(/^-/, "").split(".");
  const digits = (integer + fraction).replace(/^0+/, "");
  if (digits === "") return "0";
  let end = digits.length;
  while (digits[end - 1] === "0") end--;
  const significant = digits.slice(0, end);
  const power =
    Number(exponent ?? 0) -
    fraction.length +
    digits.length -
    significant.length;
  return (
    (mantissa.startsWith("-") ? "-" : "") + significant + "e" + String(power)
  );
}

// Why a text is not accepted JSON: malformed, a number the provider cannot
// hold exactly, or nesting deeper than the provider walks.
export type JsonFailure = Readonly<{
  kind: "syntax" | "precision" | "depth";
  message: string;
}>;

// Whether any container opens below the depth limit, scanning brackets outside
// strings. Validation and every later walk recurse once per level, so a deeper
// document is refused before it can exhaust the stack.
export function nestsTooDeep(text: string): boolean {
  let depth = 0;
  let inString = false;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (inString) {
      if (char === "\\") index++;
      else if (char === '"') inString = false;
    } else if (char === '"') inString = true;
    else if (char === "[" || char === "{") {
      depth++;
      if (depth > LIMITS.jsonDepth) return true;
    } else if (char === "]" || char === "}") depth--;
  }
  return false;
}

class NumberPrecisionError extends ValidationError {}

// Single owner of `JSON.parse` across the repository: returns a typed Result
// so callers always validate untrusted payloads with a Zod schema.
export function parseJson(text: string): Result<unknown, JsonFailure> {
  if (nestsTooDeep(text))
    return err({ kind: "depth", message: NESTING_DEPTH_ERROR });
  try {
    const parsed: unknown = JSON.parse(
      text,
      (
        _key: string,
        value: unknown,
        context?: { source?: string },
      ): unknown => {
        if (typeof value === "number") {
          const source = context?.source;
          const encoded = String(value);
          if (
            !Number.isFinite(value) ||
            source === undefined ||
            (source !== encoded &&
              decimalValue(source) !== decimalValue(encoded))
          )
            throw new NumberPrecisionError(NUMBER_PRECISION_ERROR);
        }
        return value;
      },
    );
    return ok(parsed);
  } catch (error) {
    if (error instanceof NumberPrecisionError)
      return err({ kind: "precision", message: error.message });
    if (error instanceof SyntaxError)
      return err({ kind: "syntax", message: error.message });
    throw error;
  }
}

// The path of every object member whose name repeats an earlier one after escape
// decoding. `JSON.parse` would keep the last and hide the conflict. The text
// must already have parsed.
export function duplicateMembers(
  text: string,
): ReadonlyArray<ReadonlyArray<string>> {
  const repeated: ReadonlyArray<string>[] = [];
  const open: { names: Set<string> | undefined; at: string }[] = [];
  for (const { 0: token, 1: colon } of text.matchAll(
    /"(?:[^"\\]|\\.)*"(?=(\s*:)?)|[[\]{},]/gu,
  )) {
    const container = open.at(-1);
    if (token === "{") open.push({ names: new Set(), at: "" });
    else if (token === "[") open.push({ names: undefined, at: "0" });
    else if (token === "}" || token === "]") open.pop();
    else if (token === ",") {
      if (container !== undefined && container.names === undefined)
        container.at = String(Number(container.at) + 1);
    } else if (container?.names !== undefined && colon !== undefined) {
      const name = String(JSON.parse(token));
      container.at = name;
      if (container.names.has(name)) repeated.push(open.map(({ at }) => at));
      container.names.add(name);
    }
  }
  return repeated;
}

export function parseJsonWith<S extends z.ZodType>(
  text: string,
  schema: S,
): Result<z.output<S>, string> {
  const json = parseJson(text);
  return json.ok ?
      parseWith(schema, json.value)
    : err(`invalid JSON: ${json.error.message}`);
}

// Validates an already-decoded value, answering with its issues on failure.
export function parseWith<S extends z.ZodType>(
  schema: S,
  value: unknown,
): Result<z.output<S>, string> {
  const parsed = schema.safeParse(value);
  return parsed.success ? ok(parsed.data) : err(describeIssues(parsed.error));
}

// A deployment's settings, validated together where they are read. A setting
// it cannot honor is a configuration fault.
export function parseSettings<S extends z.ZodType>(
  schema: S,
  settings: unknown,
): z.output<S> {
  const parsed = parseWith(schema, settings);
  if (!parsed.ok) throw new ValidationError(parsed.error);
  return parsed.value;
}

function describeIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const path =
        issue.path.length > 0 ? issue.path.join(".") : ROOT_PATH_LABEL;
      return `${path}: ${issue.message}`;
    })
    .join("; ");
}
