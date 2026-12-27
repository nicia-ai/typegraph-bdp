import { z } from "zod";

import {
  absoluteUriSchema,
  type JsonValue,
  jsonValueSchema,
  localNameSchema,
  type Metadata,
  metadataSchema,
  nameSegmentSchema,
} from "../../contracts.ts";
import { err, ok, type Result } from "../../result.ts";
import {
  isTypeApplication,
  parseTypeApplication,
  type TypeApplication,
} from "./type-expression.ts";

// The assembled front matter of a package, as its publisher distributes it.

const FACETS = {
  minimum: z.number().optional(),
  maximum: z.number().optional(),
  exclusiveMinimum: z.number().optional(),
  exclusiveMaximum: z.number().optional(),
  multipleOf: z.number().positive().optional(),
  minLength: z.int().nonnegative().optional(),
  maxLength: z.int().nonnegative().optional(),
  pattern: z.string().optional(),
  format: z.string().optional(),
  minItems: z.int().nonnegative().optional(),
  maxItems: z.int().nonnegative().optional(),
  uniqueItems: z.boolean().optional(),
} as const;
type Facets = Readonly<{
  [Name in FacetName]?: z.output<(typeof FACETS)[Name]>;
}>;
type FacetName = keyof typeof FACETS;

export const SCALAR_FACETS = [
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
  "minLength",
  "maxLength",
  "pattern",
  "format",
] as const satisfies ReadonlyArray<FacetName>;
export const ARRAY_FACETS = [
  "minItems",
  "maxItems",
  "uniqueItems",
] as const satisfies ReadonlyArray<FacetName>;

// One declaration of any kind: a value schema, a bead type, a property or a
// parameter. Which members are legal depends on where it stands, and the
// lowering refuses the rest.
export type Declaration = Readonly<{
  type?: string | undefined;
  arguments?: ReadonlyArray<Declaration> | undefined;
  typeParameters?: Readonly<Record<string, unknown>> | undefined;
  items?: Declaration | undefined;
  on?: ReadonlyArray<string> | undefined;
  const?: JsonValue | undefined;
  anyOf?: ReadonlyArray<Declaration> | undefined;
  arms?: Readonly<Record<string, Declaration>> | undefined;
  properties?: Readonly<Record<string, Declaration>> | undefined;
  additionalProperties?: Declaration | undefined;
  refines?: string | undefined;
  abstract?: boolean | undefined;
  // Whether a reference must name a resource of its type argument.
  enforce?: boolean | undefined;
  // A JSON Schema where no native spelling keeps the constraint.
  jsonSchema?: JsonValue | undefined;
  title?: string | undefined;
  body?: string | undefined;
  show?: ReadonlyArray<string> | undefined;
  list?: ReadonlyArray<string> | undefined;
  optional?: boolean | undefined;
  default?: JsonValue | undefined;
  access?: "computed" | "readonly" | undefined;
  about?: string | undefined;
  $metadata?: Metadata | undefined;
}> &
  Facets;

const declarationSchema: z.ZodType<Declaration> = z.lazy(() =>
  z
    .strictObject({
      type: z.string().optional(),
      arguments: z.array(declarationSchema).readonly().optional(),
      typeParameters: z
        .record(localNameSchema, z.strictObject({}))
        .readonly()
        .optional(),
      items: declarationSchema.optional(),
      on: z.array(z.string()).readonly().optional(),
      const: jsonValueSchema.optional(),
      anyOf: z.array(declarationSchema).readonly().optional(),
      arms: z.record(z.string(), declarationSchema).readonly().optional(),
      properties: z
        .record(nameSegmentSchema, declarationSchema)
        .readonly()
        .optional(),
      additionalProperties: declarationSchema.optional(),
      refines: z.string().optional(),
      abstract: z.boolean().optional(),
      enforce: z.boolean().optional(),
      jsonSchema: z.union([z.boolean(), metadataSchema]).optional(),
      title: nameSegmentSchema.optional(),
      body: nameSegmentSchema.optional(),
      show: z.array(nameSegmentSchema).readonly().optional(),
      list: z.array(nameSegmentSchema).readonly().optional(),
      optional: z.boolean().optional(),
      default: jsonValueSchema.optional(),
      access: z.enum(["computed", "readonly"]).optional(),
      about: z.string().optional(),
      $metadata: metadataSchema.optional(),
      ...FACETS,
    })
    .readonly()
    .transform((declaration, context): Declaration => {
      const expanded = expandApplication(declaration);
      if (expanded.ok) return expanded.value;
      context.issues.push({
        code: "custom",
        message: expanded.error,
        input: declaration.type,
      });
      return z.NEVER;
    }),
);

const asDeclaration = ({
  type,
  arguments: supplied,
}: TypeApplication): Declaration => ({
  type,
  ...(supplied === undefined ? {} : { arguments: supplied.map(asDeclaration) }),
});

// Expands a type written as an application into `type` and `arguments`.
function expandApplication(
  declaration: Declaration,
): Result<Declaration, string> {
  const { type } = declaration;
  if (type === undefined || !isTypeApplication(type)) return ok(declaration);
  const parsed = parseTypeApplication(type);
  if (!parsed.ok) return parsed;
  if (
    parsed.value.arguments !== undefined &&
    declaration.arguments !== undefined
  )
    return err(`The type ${type} also lists arguments`);
  return ok({ ...declaration, ...asDeclaration(parsed.value) });
}

const operationDeclarationSchema = z
  .strictObject({
    parameters: z.record(z.string(), declarationSchema).readonly().optional(),
    success: declarationSchema.optional(),
    failure: declarationSchema.optional(),
    returns: z
      .strictObject({
        about: z.string().optional(),
        $metadata: metadataSchema.optional(),
      })
      .readonly()
      .optional(),
    creates: z.boolean().optional(),
    limits: declarationSchema.optional(),
    safe: z.boolean().optional(),
    idempotent: z.boolean().optional(),
    atomic: z.boolean().optional(),
    about: z.string().optional(),
    $metadata: metadataSchema.optional(),
  })
  .readonly();
export type OperationDeclaration = z.output<typeof operationDeclarationSchema>;

const MODULE_MAPPINGS = {
  beadSchemas: z
    .record(localNameSchema, declarationSchema)
    .readonly()
    .optional(),
  beadTypes: z.record(localNameSchema, declarationSchema).readonly().optional(),
  operations: z
    .record(localNameSchema, operationDeclarationSchema)
    .readonly()
    .optional(),
} as const;

export type Module = Readonly<{
  beadSchemas?: Readonly<Record<string, Declaration>> | undefined;
  beadTypes?: Readonly<Record<string, Declaration>> | undefined;
  operations?: Readonly<Record<string, OperationDeclaration>> | undefined;
  modules?: Readonly<Record<string, Module>> | undefined;
}>;
const moduleSchema: z.ZodType<Module> = z.lazy(() =>
  z
    .strictObject({
      ...MODULE_MAPPINGS,
      modules: z.record(localNameSchema, moduleSchema).readonly().optional(),
    })
    .readonly(),
);

// The authority names the one immutable definition a package publishes. A
// package that omits it is given one by whoever installs it. `includes` belongs
// to unassembled documents.
export const distributionSchema = z
  .strictObject({
    package: localNameSchema,
    version: z
      .string()
      .regex(
        /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u,
        "Expected an exact semantic version",
      ),
    authority: absoluteUriSchema.optional(),
    imports: z
      .record(
        localNameSchema,
        z
          .strictObject({ authority: absoluteUriSchema, version: z.string() })
          .readonly(),
      )
      .readonly()
      .optional(),
    $metadata: metadataSchema.optional(),
    ...MODULE_MAPPINGS,
    modules: z.record(localNameSchema, moduleSchema).readonly().optional(),
  })
  .readonly();
export type Distribution = z.output<typeof distributionSchema>;

export const boundDistributionSchema = distributionSchema
  .unwrap()
  .extend({ authority: absoluteUriSchema })
  .readonly();
export type BoundDistribution = z.output<typeof boundDistributionSchema>;
