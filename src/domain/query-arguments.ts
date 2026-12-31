import {
  type Fault,
  type JsonValue,
  type Metadata,
  metadataSchema,
} from "../contracts.ts";
import type { BeadSchema, ParameterDeclaration } from "../contracts/model.ts";
import { duplicateMembers, parseJson, parseJsonWith } from "../parsing.ts";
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
    case "never":
    case "record":
    case "d-u":
    case "array":
    case "tuple":
    case "set":
    case "sequence":
    case "stream":
    case "rep":
      return undefined;
    default:
      return assertNever(schema);
  }
}

function isNull(schemas: Schemas, declared: BeadSchema): boolean {
  const schema = resolved(schemas, declared);
  return schema.kind === "literal" && schema.value === null;
}

const isSensitive = ({ metadata }: ParameterDeclaration): boolean =>
  metadata?.[SENSITIVE] === true;

// Whether a URL may carry a parameter at all, however it is written.
function isCarried(schemas: Schemas, parameter: ParameterDeclaration): boolean {
  const { kind } = resolved(schemas, parameter.type);
  return !isSensitive(parameter) && kind !== "sequence" && kind !== "stream";
}

function encodingOf(
  schemas: Schemas,
  parameter: ParameterDeclaration,
): Encoding | undefined {
  if (!isCarried(schemas, parameter)) return undefined;
  const schema = resolved(schemas, parameter.type);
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
      isCarried(schemas, parameter),
  );

const parametersOf = ({
  body,
}: InstalledOperation): ReadonlyMap<string, ParameterDeclaration> =>
  new Map(
    (body.signature.parameters ?? []).map((item) => [item.name, item] as const),
  );

const onlyPosted = (name: string): Result<never, Fault> =>
  invalid(`${name} can be supplied only in a POST`);

// The arguments written as the one JSON object a POST would hold. Every member
// is an argument, whatever its name.
export function bindObject(
  schemas: Schemas,
  operation: InstalledOperation,
  text: string,
): Result<Metadata, Fault> {
  const supplied = parseJsonWith(text, metadataSchema);
  if (!supplied.ok) return invalid(`The arguments: ${supplied.error}`);
  const [repeated] = duplicateMembers(text);
  if (repeated !== undefined)
    return invalid(`Repeated member: ${repeated.join(".")}`);
  const parameters = parametersOf(operation);
  for (const name of Object.keys(supplied.value)) {
    const parameter = parameters.get(name);
    if (parameter !== undefined && !isCarried(schemas, parameter))
      return onlyPosted(name);
  }
  return supplied;
}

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
  operation: InstalledOperation,
  pairs: ReadonlyArray<readonly [name: string, value: string]>,
): Result<Metadata, Fault> {
  const parameters = parametersOf(operation);
  const bound = new Map<string, JsonValue>();
  for (const [name, text] of pairs) {
    const parameter = parameters.get(name);
    if (parameter === undefined) return invalid(`Unknown argument: ${name}`);
    const encoding = encodingOf(schemas, parameter);
    if (encoding === undefined)
      return isCarried(schemas, parameter) ?
          invalid(`${name} takes an object of arguments or a POST`)
        : onlyPosted(name);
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
