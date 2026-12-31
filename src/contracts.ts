import { z } from "zod";

// Identifier and type lengths count UTF-16 code units. Storage indexes an id by
// its UTF-8 bytes in hex, at most 6 characters a code unit, which keeps every
// index entry under PostgreSQL's 2704-byte B-tree limit.
export const LIMITS = {
  pageMaximum: 200,
  requestBodyBytes: 1024 * 1024,
  importBodyBytes: 32 * 1024 * 1024,
  // One record with its escapes. A Durable Object row holds 2 MB in all.
  recordBytes: 1_900_000,
  jsonDepth: 128,
  idLength: 256,
  typeLength: 256,
  revisionLength: 256,
  resultMaximum: 1000,
  importRecords: 100_000,
  importTransferBytes: 128 * 1024 * 1024,
  graphDepthMaximum: 32,
  graphNodesMaximum: 1000,
  graphEdgesMaximum: 5000,
} as const;

export const HTTP_STATUS = {
  OK: 200,
  CREATED: 201,
  ACCEPTED: 202,
  NO_CONTENT: 204,
  NOT_MODIFIED: 304,
  BAD_REQUEST: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  METHOD_NOT_ALLOWED: 405,
  NOT_ACCEPTABLE: 406,
  CONFLICT: 409,
  GONE: 410,
  PRECONDITION_FAILED: 412,
  CONTENT_TOO_LARGE: 413,
  UNSUPPORTED_MEDIA_TYPE: 415,
  UNPROCESSABLE_CONTENT: 422,
  TOO_MANY_REQUESTS: 429,
  INTERNAL_SERVER_ERROR: 500,
  NOT_IMPLEMENTED: 501,
  BAD_GATEWAY: 502,
  SERVICE_UNAVAILABLE: 503,
} as const;

// The wire contract a scope serves, which clients select by exact match.
export const PROTOCOL_VERSION = "0.2.3-rc.8.1.3";
// The version of the Set 1 packages that contract installs.
export const SET1_VERSION = "0.2.3";

export type JsonValue =
  null | boolean | number | string | ReadonlyArray<JsonValue> | Metadata;
export type Metadata = { readonly [key: string]: JsonValue };

export const jsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.null(),
    z.boolean(),
    z.number(),
    z.string(),
    z.array(jsonValueSchema).readonly(),
    metadataSchema,
  ]),
);
function isPlainObject(value: unknown): value is object {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === null || prototype === Object.prototype;
}

// Members are validated as entries so an own `__proto__` key stays plain data.
export const metadataSchema: z.ZodType<Metadata> = z
  .custom<object>(isPlainObject, { error: "Invalid input: expected object" })
  .transform((value) => Object.entries(value))
  .pipe(z.array(z.tuple([z.string(), jsonValueSchema])))
  .transform((entries) => Object.freeze(Object.fromEntries(entries)));

const tokenSchema = z.string().min(1);
const typeNameSchema = tokenSchema.max(LIMITS.typeLength);
export const absoluteUriSchema = z
  .string()
  .regex(/^[A-Za-z][A-Za-z0-9+.-]*:[^\s]+$/u, "Expected an absolute URI")
  .refine((value) => URL.canParse(value), "Expected an absolute URI");
export const timestampSchema = z.iso.datetime({ offset: true });

// One decoded segment of an ID, and one declared property name. `@` is kept for
// pins, `-` for the service's own routes.
const NAME_SEGMENT = /^(?:[^./@-]|[^./@][^/@]|[.][^./@]|[^/@]{3,})$/su;
export const isNameSegment = (text: string): boolean =>
  text.isWellFormed() && NAME_SEGMENT.test(text);

export const nameSegmentSchema = z
  .string()
  .refine(isNameSegment, "Expected a name segment");

const isResourcePath = (text: string): boolean =>
  text.split("/").every(isNameSegment);
export const resourceIdSchema = z
  .string()
  .min(1)
  .max(LIMITS.idLength)
  .refine(isResourcePath, "Expected a resource identifier")
  .brand<"ResourceId">();
export type ResourceId = z.infer<typeof resourceIdSchema>;

// A revision a caller names, to pin a read or guard a write.
export const revisionSchema = tokenSchema
  .max(LIMITS.revisionLength)
  .brand<"Revision">();
export type Revision = z.infer<typeof revisionSchema>;

// Where a traversal resumes, as the store that served it minted it.
export const pageCursorSchema = tokenSchema.brand<"PageCursor">();
export type PageCursor = z.infer<typeof pageCursorSchema>;

export const pageLimitSchema = z
  .int()
  .min(1)
  .max(LIMITS.pageMaximum)
  .brand<"PageLimit">();
export type PageLimit = z.infer<typeof pageLimitSchema>;
// An absent or null scope names the current store. Under "uri" the id is
// itself an absolute URI.
const scopeSchema = z.union([absoluteUriSchema, z.literal("uri"), z.null()]);
export const resourceRefSchema = z
  .strictObject({
    scope: scopeSchema.optional(),
    id: tokenSchema,
    rev: tokenSchema.optional(),
  })
  .refine(
    ({ scope, id }) =>
      scope === "uri" ?
        absoluteUriSchema.safeParse(id).success
      : isResourcePath(id),
    { path: ["id"], error: "Expected an ID its scope can hold" },
  )
  .readonly();
export type ResourceRef = z.infer<typeof resourceRefSchema>;

const callerPrincipalObject = z.strictObject({
  id: absoluteUriSchema.optional(),
  displayName: z.string().optional(),
  roles: z.array(z.string()).readonly().optional(),
});

type Named = Readonly<{
  id?: string | undefined;
  displayName?: string | undefined;
}>;
const isNamed = ({ id, displayName = "" }: Named): boolean =>
  id !== undefined || displayName !== "";
const UNNAMED = "A principal has an ID or a display name";
const CHANNEL_BASIS = "channel-authenticated";

const callerPrincipalSchema = callerPrincipalObject
  .refine(isNamed, UNNAMED)
  .readonly();
const principalSchema = callerPrincipalObject
  .extend({ basis: tokenSchema, authority: absoluteUriSchema.optional() })
  .refine(isNamed, UNNAMED)
  .refine(
    ({ id, basis }) => id !== undefined || basis !== CHANNEL_BASIS,
    "An authenticated principal has an ID",
  )
  .readonly();

export const callerProvenanceSchema = z
  .strictObject({
    principals: z.array(callerPrincipalSchema).readonly().optional(),
    message: z.string().optional(),
    metadata: metadataSchema.optional(),
  })
  .readonly();
export type CallerProvenance = z.infer<typeof callerProvenanceSchema>;

const INCEPTIONS = ["create", "import", "revive", "unknown"] as const;
export type Inception = (typeof INCEPTIONS)[number];
// What the write that began this period of existence recorded about itself.
const creationSchema = z
  .strictObject({
    principals: z.array(principalSchema).readonly(),
    committedAt: timestampSchema.optional(),
    message: z.string().optional(),
    metadata: metadataSchema.optional(),
  })
  .readonly();
export type CreationEvidence = z.infer<typeof creationSchema>;
export const provenanceSchema = z
  .strictObject({
    principals: z.array(principalSchema).readonly(),
    inception: z.enum(INCEPTIONS),
    committedAt: timestampSchema,
    previousRevision: tokenSchema.optional(),
    creation: creationSchema.optional(),
    message: z.string().optional(),
    metadata: metadataSchema.optional(),
  })
  .readonly();
export type Provenance = z.infer<typeof provenanceSchema>;

export const liveBodySchema = jsonValueSchema.refine(
  (value) => value !== null,
  "a live resource body cannot be null",
);

const storageClassSchema = z.enum(["durable", "ephemeral", "intrinsic"]);

// `current` and `transaction` are snapshot facts a history export adds. They
// are no part of a stored revision.
const resourceObject = z.strictObject({
  id: resourceRefSchema,
  type: typeNameSchema,
  authority: absoluteUriSchema.optional(),
  body: liveBodySchema,
  metadata: metadataSchema.optional(),
  provenance: provenanceSchema.optional(),
  createdAt: timestampSchema.optional(),
  storageClass: storageClassSchema.optional(),
  current: z.boolean().optional(),
  transaction: tokenSchema.optional(),
});

// What a resource's envelope can hold, which is where every field path starts.
export const RESOURCE_FIELDS: ReadonlySet<string> = new Set([
  ...Object.keys(resourceObject.shape),
  "retired",
]);

const liveResourceSchema = resourceObject
  .extend({ retired: z.literal(false).optional() })
  .readonly();
const tombstoneSchema = resourceObject
  .extend({ retired: z.literal(true), body: z.null() })
  .readonly();
export const resourceSchema = z.union([liveResourceSchema, tombstoneSchema]);
export type Resource = z.infer<typeof resourceSchema>;
export type LiveResource = z.infer<typeof liveResourceSchema>;

export const isLive = (resource: Resource): resource is LiveResource =>
  resource.retired !== true;

// The editable part of a resource.
export type ResourceState = Readonly<{
  type: string;
  authority?: string | undefined;
  body: LiveResource["body"];
  metadata?: Metadata | undefined;
}>;

const jsonPointerSchema = z
  .string()
  .regex(/^(?:\/(?:[^~]|~[01])*)?$/u, "Expected a JSON Pointer");
export const localNameSchema = z
  .string()
  .regex(/^[A-Za-z][A-Za-z0-9_-]*$/u, "Expected a local name");
export const selectorSchema = z
  .strictObject({
    include: z.array(jsonPointerSchema).readonly().optional(),
    omit: z.array(jsonPointerSchema).readonly().optional(),
    expand: z.array(localNameSchema).readonly().optional(),
  })
  .readonly();
export type Selector = z.infer<typeof selectorSchema>;

// An RFC 6902 operation ignores the members its `op` does not define.
export const jsonPatchSchema = z
  .array(
    z.discriminatedUnion("op", [
      z
        .object({
          op: z.enum(["add", "replace", "test"]),
          path: jsonPointerSchema,
          value: jsonValueSchema,
        })
        .readonly(),
      z.object({ op: z.literal("remove"), path: jsonPointerSchema }).readonly(),
      z
        .object({
          op: z.enum(["move", "copy"]),
          path: jsonPointerSchema,
          from: jsonPointerSchema,
        })
        .readonly(),
    ]),
  )
  .readonly();
export type JsonPatch = z.infer<typeof jsonPatchSchema>;

const FAULT_CODES = [
  "malformed-request",
  "invalid-parameter",
  "unauthenticated",
  "forbidden",
  "resource-not-found",
  "resource-retired",
  "revision-mismatch",
  "precondition-failed",
  "identity-taken",
  "referential-integrity",
  "validation-failed",
  "cursor-expired",
  "request-too-large",
  "unsupported-media-type",
  "limit-exceeded",
  "rate-limited",
  "capability-not-supported",
  "temporarily-unavailable",
  "not-acceptable",
  "unsupported-version",
  "method-not-allowed",
  "committed-result-unavailable",
  "outcome-unknown",
  "upstream-failure",
] as const;

// What distinguishes one Stdlib refusal from another under one problem code.
export const STDLIB_REASONS = [
  "malformed-query",
  "query-capability-unsupported",
  "search-mode-unsupported",
  "match-mode-unsupported",
  "graph-depth-exceeded",
] as const;

export const faultSchema = z
  .strictObject({
    code: z.enum(FAULT_CODES),
    detail: z.string().optional(),
    stdlibReason: z.enum(STDLIB_REASONS).optional(),
    // The one-based position of the import record at fault.
    offendingRecord: z.int().positive().optional(),
  })
  .readonly();
export type Fault = z.infer<typeof faultSchema>;
