import type { Metadata } from "../../contracts.ts";
import type {
  BeadSchema,
  OperationBody,
  ParameterDeclaration,
  RecordSchema,
  Signature,
  TransferFormat,
} from "../../contracts/model.ts";
import { canonicalJson, toJson } from "../json.ts";
import { describedBy } from "./annotations.ts";
import type { Declaration } from "./distribution.ts";
import type { Scoped } from "./instances.ts";
import { lower } from "./lowering.ts";
import { invalidPackage, type Member } from "./namespace.ts";
import { normalForm, resolved, type Schemas, schemasIn } from "./schemas.ts";
import { valueProblem } from "./value.ts";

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
    response: ["json", "markdown", "page", "jsonl", "sse"],
  },
  stream: { request: ["jsonl"], response: ["jsonl", "sse"] },
};

// The parameter annotation that keeps an argument out of URLs.
export const SENSITIVE = "sensitive";

const isSequence = (
  schema: BeadSchema,
): schema is Extract<BeadSchema, { kind: "sequence" | "stream" }> =>
  schema.kind === "sequence" || schema.kind === "stream";

export const admitsSequence = (schemas: Schemas, schema: BeadSchema): boolean =>
  schemasIn(schemas, schema).some(isSequence);

// Finds the one slot of a direction among its direct positions and refuses a
// sequence anywhere else.
function slotOf(
  schemas: Schemas,
  positions: ReadonlyArray<
    Readonly<{ name: string | undefined; type: BeadSchema; required: boolean }>
  >,
  refuse: (detail: string) => Error,
): Slot | undefined {
  const slots = positions.flatMap(({ name, type: declared, required }) => {
    const type = resolved(schemas, declared);
    if (!isSequence(type)) {
      if (admitsSequence(schemas, type)) throw refuse("nests a sequence");
      return [];
    }
    if (admitsSequence(schemas, type.element)) throw refuse("nests a sequence");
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
    // Whether the scope keeps the reply each idempotency key earned.
    idempotency: boolean;
    schemas: Schemas;
  }>,
): InstalledOperation {
  const { member, id, scopeOf, binding, idempotency, schemas } = input;
  const { declaration, space, path } = member;
  const refuse = (detail: string): Error =>
    invalidPackage(space.name, `operation ${path} ${detail}`);
  const parameters = Object.entries(declaration.parameters ?? {}).map(
    ([name, parameter]): ParameterDeclaration => {
      const type = lower(scopeOf(parameter));
      const fallback = parameter.default;
      if (name === "scope") throw refuse("declares a scope parameter");
      const sensitive = parameter.$metadata?.[SENSITIVE];
      if (sensitive !== undefined && typeof sensitive !== "boolean")
        throw refuse(`marks ${name} sensitive with a value that is no Boolean`);
      if (fallback !== undefined) {
        const problem =
          isSequence(resolved(schemas, type)) ?
            "a sequence has no default"
          : valueProblem({ schema: type, value: fallback, schemas });
        if (problem !== undefined)
          throw refuse(`has an invalid default for ${name}: ${problem}`);
      }
      return {
        name,
        type,
        required: parameter.optional !== true,
        ...(fallback === undefined ? {} : { default: fallback }),
        ...describedBy(parameter),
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
  if (failure !== undefined && admitsSequence(schemas, failure))
    throw refuse("fails with a sequence");
  const request = slotOf(
    schemas,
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
      slotOf(
        schemas,
        [{ name: undefined, type: success, required: true }],
        refuse,
      )
    );
  const { safe, idempotent } = declaration;
  if (safe === true && idempotent === false)
    throw refuse("is safe, so repeating it cannot matter");
  const { returns } = declaration;
  const signature: Signature = {
    parameters,
    ...(success === undefined ? {} : { success }),
    ...(failure === undefined ? {} : { failure }),
    ...(returns === undefined ? {} : { returns: describedBy(returns) }),
    ...(declaration.creates === undefined ?
      {}
    : { creates: declaration.creates }),
  };
  const { about } = describedBy(declaration);
  return {
    id,
    authority: space.authority,
    member: path,
    binding: binding.kind,
    request,
    response,
    requestFormats: OFFERS[request?.form ?? "none"].request,
    // Reading on through pages must never run a write twice.
    responseFormats: OFFERS[response?.form ?? "none"].response.filter(
      (format) => format !== "page" || safe === true,
    ),
    body: {
      packageAuthority: space.authority,
      memberName: path,
      ...(about === undefined ? {} : { about }),
      signature,
      ...limitsOf({ declaration, binding, scopeOf, refuse, schemas }),
      ...(safe === undefined ? {} : { safe }),
      ...(idempotent === undefined ? {} : { idempotent }),
      idempotency: idempotency && binding.kind === "call",
      // Every Call runs in one transaction, so it commits whole or not at all.
      // A binding of its own promises nothing here: Invoke has only the
      // guarantees of the operation it addresses.
      ...(safe === true || binding.kind !== "call" ? {} : { atomic: true }),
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
    schemas: Schemas;
  }>,
): Pick<OperationBody, "limits"> {
  const { declaration, binding, scopeOf, refuse, schemas } = input;
  if (declaration.limits === undefined) {
    if (binding.limits !== undefined)
      throw refuse("declares no limits, so none can be installed");
    return {};
  }
  const schema = resolved(schemas, lower(scopeOf(declaration.limits)));
  if (!isLimitsSchema(schema))
    throw refuse("needs a closed limits record with optional fields");
  if (binding.limits === undefined) return {};
  const problem = valueProblem({
    schema,
    value: binding.limits,
    schemas,
  });
  if (problem !== undefined) throw refuse(`has invalid limits: ${problem}`);
  return { limits: binding.limits };
}

const isLimitsSchema = (schema: BeadSchema): schema is RecordSchema =>
  schema.kind === "record" &&
  schema.additionalProperties === undefined &&
  schema.properties.every(({ required }) => !required);

// Whether a registered write can stand in for its Core operation: the same
// parameters, results and formats. Names of flags and help text do not count.
export function matchesSignature(
  schemas: Schemas,
  candidate: InstalledOperation,
  core: InstalledOperation,
): boolean {
  return (
    candidate.binding === "call" &&
    contractOf(schemas, candidate) === contractOf(schemas, core)
  );
}

function contractOf(schemas: Schemas, operation: InstalledOperation): string {
  const { parameters = [], success, failure } = operation.body.signature;
  const plain = (schema: BeadSchema | undefined): BeadSchema | undefined =>
    schema === undefined ? undefined : normalForm(schemas, schema);
  return canonicalJson(
    toJson({
      parameters: Object.fromEntries(
        parameters.map(({ name, type, required, default: fallback }) => [
          name,
          {
            type: plain(type),
            required: required === true,
            ...(fallback === undefined ? {} : { default: [fallback] }),
          },
        ]),
      ),
      success: plain(success),
      failure: plain(failure),
      requestFormats: operation.requestFormats,
      responseFormats: operation.responseFormats,
    }) ?? null,
  );
}
