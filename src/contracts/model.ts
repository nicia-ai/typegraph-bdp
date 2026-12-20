import { z } from "zod";

import {
  absoluteUriSchema,
  type JsonValue,
  jsonValueSchema,
  type Metadata,
  metadataSchema,
} from "../contracts.ts";

// The Model package's schema language and the bodies of installed descriptors.

// A type path, qualified by the authority that defines it.
export const typeRefSchema = z
  .strictObject({
    authority: absoluteUriSchema.optional(),
    type: z.string().min(1),
  })
  .readonly();
export type TypeRef = z.infer<typeof typeRefSchema>;

const scalarConstraintsSchema = z
  .strictObject({
    minimum: z.number().optional(),
    maximum: z.number().optional(),
    exclusiveMinimum: z.number().optional(),
    exclusiveMaximum: z.number().optional(),
    multipleOf: z.number().optional(),
    minLength: z.int().optional(),
    maxLength: z.int().optional(),
    pattern: z.string().optional(),
    format: z.string().optional(),
  })
  .readonly();
export type ScalarConstraints = z.infer<typeof scalarConstraintsSchema>;

const arrayConstraintsSchema = z
  .strictObject({
    minItems: z.int().optional(),
    maxItems: z.int().optional(),
    uniqueItems: z.boolean().optional(),
  })
  .readonly();

export type PropertySchema = Readonly<{
  name: string;
  type: BeadSchema;
  required: boolean;
  access?: "computed" | "readonly" | undefined;
  about?: string | undefined;
  metadata?: Metadata | undefined;
}>;
// The property names that select a record's document and list views.
type Presentation = Readonly<{
  title?: string | undefined;
  body?: string | undefined;
  show?: ReadonlyArray<string> | undefined;
  list?: ReadonlyArray<string> | undefined;
}>;
export type RecordSchema = Readonly<{
  kind: "record";
  properties: ReadonlyArray<PropertySchema>;
  open: boolean;
}> &
  Presentation;
export type ScalarSchema = Readonly<{
  kind: "scalar";
  of: "string" | "number" | "integer" | "bool" | "bytes";
  constraints?: ScalarConstraints | undefined;
}>;
type SequenceSchema = Readonly<{
  kind: "sequence" | "stream";
  element: BeadSchema;
}>;
export type BeadSchema =
  | ScalarSchema
  | Readonly<{ kind: "any" }>
  | Readonly<{ kind: "literal"; value: JsonValue }>
  | RecordSchema
  | Readonly<{
      kind: "d-u";
      arms: ReadonlyArray<
        Readonly<{ tag: string; payload?: BeadSchema | undefined }>
      >;
    }>
  | Readonly<{ kind: "union"; options: ReadonlyArray<BeadSchema> }>
  | Readonly<{
      kind: "array";
      element: BeadSchema;
      constraints?: z.infer<typeof arrayConstraintsSchema> | undefined;
    }>
  | SequenceSchema
  | Readonly<{
      kind: "set";
      element: BeadSchema;
      on?: ReadonlyArray<string> | undefined;
    }>
  | Readonly<{ kind: "ref"; to?: TypeRef | undefined }>
  | Readonly<{ kind: "link"; relationship: TypeRef; compact: boolean }>
  | Readonly<{
      kind: "json-type";
      jsonSchema:
        | Readonly<{ kind: "inline"; text: string }>
        | Readonly<{ kind: "url"; url: string }>;
      id?: string | undefined;
    }>;

export const beadSchemaSchema: z.ZodType<BeadSchema> = z.lazy(() =>
  z.discriminatedUnion("kind", [
    z
      .strictObject({
        kind: z.literal("scalar"),
        of: z.enum(["string", "number", "integer", "bool", "bytes"]),
        constraints: scalarConstraintsSchema.optional(),
      })
      .readonly(),
    z.strictObject({ kind: z.literal("any") }).readonly(),
    z
      .strictObject({ kind: z.literal("literal"), value: jsonValueSchema })
      .readonly(),
    z
      .strictObject({
        kind: z.literal("record"),
        properties: z
          .array(
            z
              .strictObject({
                name: z.string(),
                type: beadSchemaSchema,
                required: z.boolean(),
                access: z.enum(["computed", "readonly"]).optional(),
                about: z.string().optional(),
                metadata: metadataSchema.optional(),
              })
              .readonly(),
          )
          .readonly(),
        open: z.boolean(),
        title: z.string().optional(),
        body: z.string().optional(),
        show: z.array(z.string()).readonly().optional(),
        list: z.array(z.string()).readonly().optional(),
      })
      .readonly(),
    z
      .strictObject({
        kind: z.literal("d-u"),
        arms: z
          .array(
            z
              .strictObject({
                tag: z.string(),
                payload: beadSchemaSchema.optional(),
              })
              .readonly(),
          )
          .readonly(),
      })
      .readonly(),
    z
      .strictObject({
        kind: z.literal("union"),
        options: z.array(beadSchemaSchema).readonly(),
      })
      .readonly(),
    z
      .strictObject({
        kind: z.literal("array"),
        element: beadSchemaSchema,
        constraints: arrayConstraintsSchema.optional(),
      })
      .readonly(),
    z
      .strictObject({
        kind: z.enum(["sequence", "stream"]),
        element: beadSchemaSchema,
      })
      .readonly(),
    z
      .strictObject({
        kind: z.literal("set"),
        element: beadSchemaSchema,
        on: z.array(z.string()).readonly().optional(),
      })
      .readonly(),
    z
      .strictObject({ kind: z.literal("ref"), to: typeRefSchema.optional() })
      .readonly(),
    z
      .strictObject({
        kind: z.literal("link"),
        relationship: typeRefSchema,
        compact: z.boolean(),
      })
      .readonly(),
    z
      .strictObject({
        kind: z.literal("json-type"),
        jsonSchema: z.discriminatedUnion("kind", [
          z
            .strictObject({ kind: z.literal("inline"), text: z.string() })
            .readonly(),
          z
            .strictObject({ kind: z.literal("url"), url: z.string() })
            .readonly(),
        ]),
        id: z.string().optional(),
      })
      .readonly(),
  ]),
);

const parameterSchema = z
  .strictObject({
    name: z.string().min(1),
    type: beadSchemaSchema,
    default: jsonValueSchema.optional(),
    required: z.boolean().optional(),
    about: z.string().optional(),
    metadata: metadataSchema.optional(),
  })
  .readonly();
export type ParameterDeclaration = z.infer<typeof parameterSchema>;

const signatureSchema = z
  .strictObject({
    parameters: z.array(parameterSchema).readonly().optional(),
    success: beadSchemaSchema.optional(),
    failure: beadSchemaSchema.optional(),
    returns: z
      .strictObject({
        about: z.string().optional(),
        metadata: metadataSchema.optional(),
      })
      .readonly()
      .optional(),
    creates: z.boolean().optional(),
  })
  .readonly();
export type Signature = z.infer<typeof signatureSchema>;

const memberObject = z.strictObject({
  packageAuthority: absoluteUriSchema,
  memberName: z.string().min(1),
  about: z.string().optional(),
});

export const operationBodySchema = memberObject
  .extend({
    signature: signatureSchema,
    limitsFor: z.string().optional(),
    limits: metadataSchema.optional(),
    pure: z.boolean().optional(),
    safe: z.boolean().optional(),
    idempotent: z.boolean().optional(),
    idempotency: z.boolean().optional(),
    atomic: z.boolean().optional(),
  })
  .readonly();
export type OperationBody = z.infer<typeof operationBodySchema>;

export const beadTypeBodySchema = memberObject
  .extend({
    refines: typeRefSchema.optional(),
    abstract: z.boolean().optional(),
    bodySchema: beadSchemaSchema,
    supertypes: z.array(typeRefSchema).readonly(),
  })
  .readonly();
export type BeadTypeBody = z.infer<typeof beadTypeBodySchema>;

export const packageBodySchema = z
  .strictObject({
    name: z.string().min(1),
    version: z.string().min(1),
    packageAuthority: absoluteUriSchema,
    imports: z.record(
      z.string(),
      z.strictObject({ id: z.string(), rev: z.string().optional() }).readonly(),
    ),
    members: z.record(
      z.string(),
      z.strictObject({ id: z.string() }).readonly(),
    ),
  })
  .readonly();
export type PackageBody = z.infer<typeof packageBodySchema>;

// The formats a call's success can take. The signature alone determines which
// of them an operation offers.
export const TRANSFER_FORMATS = ["json", "markdown", "jsonl", "sse"] as const;
export type TransferFormat = (typeof TRANSFER_FORMATS)[number];
