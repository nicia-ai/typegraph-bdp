import type { z } from "zod";

import { ValidationError } from "./errors.ts";
import type { Result } from "./result.ts";
import { err, ok } from "./result.ts";

const ROOT_PATH_LABEL = "(root)";

export const NUMBER_PRECISION_ERROR =
  "The JSON number cannot round-trip at the provider's supported precision";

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

// Why a text is not accepted JSON: malformed, or a number the provider cannot
// hold exactly.
export type JsonFailure = Readonly<{
  kind: "syntax" | "precision";
  message: string;
}>;

class NumberPrecisionError extends ValidationError {}

// Single owner of `JSON.parse` across the repository: returns a typed Result
// so callers always validate untrusted payloads with a Zod schema.
export function parseJson(text: string): Result<unknown, JsonFailure> {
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

export function parseJsonWith<S extends z.ZodType>(
  text: string,
  schema: S,
): Result<z.output<S>, string> {
  const json = parseJson(text);
  if (!json.ok) return err(`invalid JSON: ${json.error.message}`);
  const parsed = schema.safeParse(json.value);
  return parsed.success ? ok(parsed.data) : err(describeIssues(parsed.error));
}

export function describeIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const path =
        issue.path.length > 0 ? issue.path.join(".") : ROOT_PATH_LABEL;
      return `${path}: ${issue.message}`;
    })
    .join("; ");
}
