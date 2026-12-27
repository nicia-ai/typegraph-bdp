import type { Fault, JsonValue, Metadata } from "../contracts.ts";
import type { BeadSchema, ParameterDeclaration } from "../contracts/model.ts";
import { parseJson } from "../parsing.ts";
import { assertNever, ok, type Result } from "../result.ts";
import { invalid } from "./fault.ts";
import { isJsonArray } from "./json.ts";
import { type InstalledOperation, SENSITIVE } from "./packages/operations.ts";
import { resolved, type Schemas } from "./packages/schemas.ts";

// The arguments of a safe Call as query parameters, so that a URL can ask for
// what a request body otherwise would. A declared type fixes how its text is
// read, and nothing is ever guessed from the text itself.

type Scalar = "text" | "number" | "boolean" | "reference";
type Encoding = Readonly<{ of: Scalar; repeated: boolean }>;

function scalarOf(schemas: Schemas, declared: BeadSchema): Scalar | undefined {
  const schema = resolved(schemas, declared);
  switch (schema.kind) {
    case "scalar":
      switch (schema.of) {
        case "string":
        case "bytes":
          return "text";
        case "number":
        case "integer":
          return "number";
        case "bool":
          return "boolean";
        default:
          return assertNever(schema.of);
      }
    case "literal":
      return (
        typeof schema.value === "string" ? "text"
        : typeof schema.value === "number" ? "number"
        : typeof schema.value === "boolean" ? "boolean"
        : undefined
      );
    case "ref":
      return "reference";
    case "link":
      return schema.compact ? "reference" : undefined;
    case "union": {
      // Null has no spelling here, so it leaves the others no less certain.
      const [only, other] = new Set(
        schema.options
          .filter((option) => !isNull(schemas, option))
          .map((option) => scalarOf(schemas, option)),
      );
      return other === undefined ? only : undefined;
    }
    case "any":
    case "record":
    case "d-u":
    case "array":
    case "set":
    case "sequence":
    case "stream":
    case "rep":
    case "json-type":
      return undefined;
    default:
      return assertNever(schema);
  }
}

function isNull(schemas: Schemas, declared: BeadSchema): boolean {
  const schema = resolved(schemas, declared);
  return schema.kind === "literal" && schema.value === null;
}

function encodingOf(
  schemas: Schemas,
  { name, type, metadata }: ParameterDeclaration,
): Encoding | undefined {
  if (name.startsWith("bdp-") || metadata?.[SENSITIVE] === true)
    return undefined;
  const schema = resolved(schemas, type);
  const repeated = schema.kind === "array";
  const of = scalarOf(schemas, repeated ? schema.element : schema);
  return of === undefined ? undefined : { of, repeated };
}

// Whether a URL alone can invoke an operation.
export const isQueryable = (
  schemas: Schemas,
  { body }: InstalledOperation,
): boolean =>
  body.safe === true &&
  (body.signature.parameters ?? []).every(
    (parameter) =>
      parameter.required !== true ||
      parameter.default !== undefined ||
      encodingOf(schemas, parameter) !== undefined,
  );

function readText(of: Scalar, text: string): JsonValue | undefined {
  switch (of) {
    case "text":
      return text;
    case "boolean":
      return (
        text === "true" ? true
        : text === "false" ? false
        : undefined
      );
    case "number": {
      const parsed = /^-?\d/u.test(text) ? parseJson(text) : undefined;
      return parsed?.ok === true && typeof parsed.value === "number" ?
          parsed.value
        : undefined;
    }
    case "reference": {
      const split = text.indexOf("@");
      return split < 0 ?
          { id: text }
        : { id: text.slice(0, split), rev: text.slice(split + 1) };
    }
    default:
      return assertNever(of);
  }
}

export function bindQuery(
  schemas: Schemas,
  { body }: InstalledOperation,
  pairs: ReadonlyArray<readonly [name: string, value: string]>,
): Result<Metadata, Fault> {
  const parameters = new Map(
    (body.signature.parameters ?? []).map((item) => [item.name, item] as const),
  );
  const bound = new Map<string, JsonValue>();
  for (const [name, text] of pairs) {
    const parameter = parameters.get(name);
    if (parameter === undefined) return invalid(`Unknown argument: ${name}`);
    const encoding = encodingOf(schemas, parameter);
    if (encoding === undefined)
      return invalid(`${name} can be supplied only in a POST`);
    const value = readText(encoding.of, text);
    if (value === undefined)
      return invalid(`${name} is not written as its type requires`);
    const known = bound.get(name);
    if (!encoding.repeated) {
      if (known !== undefined) return invalid(`Repeated argument: ${name}`);
      bound.set(name, value);
    } else bound.set(name, isJsonArray(known) ? [...known, value] : [value]);
  }
  return ok(Object.fromEntries(bound));
}
