import type { Metadata } from "../../contracts.ts";
import type {
  BeadSchema,
  OperationBody,
  ParameterDeclaration,
  RecordSchema,
  Signature,
  TransferFormat,
} from "../../contracts/model.ts";
import { assertNever } from "../../result.ts";
import { canonicalJson, toJson } from "../json.ts";
import type { Declaration } from "./distribution.ts";
import type { Scoped } from "./instances.ts";
import { lower } from "./lowering.ts";
import { invalidPackage, type Member } from "./namespace.ts";
import { type RelationshipSchemas, valueProblem } from "./value.ts";

// Where a signature carries its one sequence in a direction: the whole value,
// or the named property or parameter.
type Slot = Readonly<{
  name: string | undefined;
  form: "sequence" | "stream";
  element: BeadSchema;
}>;

// How the service carries out an installed operation. An intrinsic keeps its
// fixed HTTP binding and is never dispatched through Call.
export type OperationBinding = Readonly<{
  kind: "call" | "intrinsic";
  limits?: Metadata | undefined;
}>;

export type InstalledOperation = Readonly<{
  id: string;
  authority: string;
  member: string;
  binding: OperationBinding["kind"];
  body: OperationBody;
  request: Slot | undefined;
  response: Slot | undefined;
  requestFormats: ReadonlyArray<TransferFormat>;
  responseFormats: ReadonlyArray<TransferFormat>;
}>;

// Model's offers for each slot, in order: none, a finite `seq<T>`, or a
// `stream<T>` that may stay open.
const OFFERS: Readonly<
  Record<
    "none" | Slot["form"],
    Readonly<{
      request: ReadonlyArray<TransferFormat>;
      response: ReadonlyArray<TransferFormat>;
    }>
  >
> = {
  none: { request: ["json"], response: ["json", "markdown"] },
  sequence: {
    request: ["json", "jsonl"],
    response: ["json", "markdown", "jsonl", "sse"],
  },
  stream: { request: ["jsonl"], response: ["jsonl", "sse"] },
};

const isSequence = (
  schema: BeadSchema,
): schema is Extract<BeadSchema, { kind: "sequence" | "stream" }> =>
  schema.kind === "sequence" || schema.kind === "stream";

function holdsSequence(schema: BeadSchema): boolean {
  switch (schema.kind) {
    case "sequence":
    case "stream":
      return true;
    case "record":
      return schema.properties.some(({ type }) => holdsSequence(type));
    case "d-u":
      return schema.arms.some(
        ({ payload }) => payload !== undefined && holdsSequence(payload),
      );
    case "union":
      return schema.options.some(holdsSequence);
    case "array":
    case "set":
      return holdsSequence(schema.element);
    case "any":
    case "literal":
    case "scalar":
    case "json-type":
    case "ref":
    case "link":
      return false;
    default:
      return assertNever(schema);
  }
}

export const admitsSequence = holdsSequence;

// Finds the one slot of a direction among its direct positions and refuses a
// sequence anywhere else.
function slotOf(
  positions: ReadonlyArray<
    Readonly<{ name: string | undefined; type: BeadSchema; required: boolean }>
  >,
  refuse: (detail: string) => Error,
): Slot | undefined {
  const slots = positions.flatMap(({ name, type, required }) => {
    if (!isSequence(type)) {
      if (holdsSequence(type)) throw refuse("nests a sequence");
      return [];
    }
    if (holdsSequence(type.element)) throw refuse("nests a sequence");
    if (!required) throw refuse("has an optional sequence");
    return [{ name, form: type.kind, element: type.element }];
  });
  if (slots.length > 1) throw refuse("has two sequences in one direction");
  return slots[0];
}

export function installOperation(
  input: Readonly<{
    member: Extract<Member, { kind: "operation" }>;
    id: string;
    scopeOf: (declaration: Declaration) => Scoped;
    binding: OperationBinding;
    relationships: RelationshipSchemas;
  }>,
): InstalledOperation {
  const { member, id, scopeOf, binding, relationships } = input;
  const { declaration, space, path } = member;
  const refuse = (detail: string): Error =>
    invalidPackage(space.name, `operation ${path} ${detail}`);
  const parameters = Object.entries(declaration.parameters ?? {}).map(
    ([name, parameter]): ParameterDeclaration => {
      const type = lower(scopeOf(parameter));
      const fallback = parameter.default;
      if (name === "scope") throw refuse("declares a scope parameter");
      if (fallback !== undefined) {
        const problem =
          isSequence(type) ?
            "a sequence has no default"
          : valueProblem({ schema: type, value: fallback, relationships });
        if (problem !== undefined)
          throw refuse(`has an invalid default for ${name}: ${problem}`);
      }
      return {
        name,
        type,
        required: parameter.optional !== true,
        ...(fallback === undefined ? {} : { default: fallback }),
        ...(parameter.about === undefined ? {} : { about: parameter.about }),
        ...(parameter.$metadata === undefined ?
          {}
        : { metadata: parameter.$metadata }),
      };
    },
  );
  const success =
    declaration.success === undefined ?
      undefined
    : lower(scopeOf(declaration.success));
  const failure =
    declaration.failure === undefined ?
      undefined
    : lower(scopeOf(declaration.failure));
  if (failure !== undefined && holdsSequence(failure))
    throw refuse("fails with a sequence");
  const request = slotOf(
    parameters.map(({ name, type, required }) => ({
      name,
      type,
      required: required === true,
    })),
    refuse,
  );
  // A sequence is the whole success or no part of it.
  const response =
    success === undefined ? undefined : (
      slotOf([{ name: undefined, type: success, required: true }], refuse)
    );
  const { pure, safe, idempotent } = declaration;
  if (pure === true && safe === false) throw refuse("is pure and unsafe");
  const { returns } = declaration;
  const signature: Signature = {
    parameters,
    ...(success === undefined ? {} : { success }),
    ...(failure === undefined ? {} : { failure }),
    ...(returns === undefined ?
      {}
    : {
        returns: {
          ...(returns.about === undefined ? {} : { about: returns.about }),
          ...(returns.$metadata === undefined ?
            {}
          : { metadata: returns.$metadata }),
        },
      }),
    ...(declaration.creates === undefined ?
      {}
    : { creates: declaration.creates }),
  };
  const isSafe = safe ?? pure;
  return {
    id,
    authority: space.authority,
    member: path,
    binding: binding.kind,
    request,
    response,
    requestFormats: OFFERS[request?.form ?? "none"].request,
    responseFormats: OFFERS[response?.form ?? "none"].response,
    body: {
      packageAuthority: space.authority,
      memberName: path,
      ...(declaration.about === undefined ? {} : { about: declaration.about }),
      signature,
      ...limitsOf({ declaration, binding, scopeOf, refuse, relationships }),
      ...(pure === undefined ? {} : { pure }),
      ...(isSafe === undefined ? {} : { safe: isSafe }),
      ...(idempotent === undefined ? {} : { idempotent }),
      // Every Call runs in one transaction with its replay record, so each one
      // honors a key and commits whole or not at all.
      idempotency: binding.kind === "call",
      ...(isSafe === true ? {} : { atomic: true }),
      ...(declaration.limits === undefined ? {} : { limitsFor: space.version }),
    },
  };
}

function limitsOf(
  input: Readonly<{
    declaration: Extract<Member, { kind: "operation" }>["declaration"];
    binding: OperationBinding;
    scopeOf: (declaration: Declaration) => Scoped;
    refuse: (detail: string) => Error;
    relationships: RelationshipSchemas;
  }>,
): Pick<OperationBody, "limits"> {
  const { declaration, binding, scopeOf, refuse, relationships } = input;
  if (declaration.limits === undefined) {
    if (binding.limits !== undefined)
      throw refuse("declares no limits, so none can be installed");
    return {};
  }
  const schema: BeadSchema = lower(scopeOf(declaration.limits));
  if (!isLimitsSchema(schema))
    throw refuse("needs a closed limits record with optional fields");
  if (binding.limits === undefined) return {};
  const problem = valueProblem({
    schema,
    value: binding.limits,
    relationships,
  });
  if (problem !== undefined) throw refuse(`has invalid limits: ${problem}`);
  return { limits: binding.limits };
}

const isLimitsSchema = (schema: BeadSchema): schema is RecordSchema =>
  schema.kind === "record" &&
  !schema.open &&
  schema.properties.every(({ required }) => !required);

// Whether a registered write can stand in for its Core operation: the same
// parameters, results and formats. Names of flags and help text do not count.
export function matchesSignature(
  candidate: InstalledOperation,
  core: InstalledOperation,
): boolean {
  return (
    candidate.binding === "call" && contractOf(candidate) === contractOf(core)
  );
}

function contractOf(operation: InstalledOperation): string {
  const { parameters = [], success, failure } = operation.body.signature;
  return canonicalJson(
    toJson({
      parameters: Object.fromEntries(
        parameters.map(({ name, type, required, default: fallback }) => [
          name,
          {
            type,
            required: required === true,
            ...(fallback === undefined ? {} : { default: [fallback] }),
          },
        ]),
      ),
      success,
      failure,
      requestFormats: operation.requestFormats,
      responseFormats: operation.responseFormats,
    }) ?? null,
  );
}
