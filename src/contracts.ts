import { z } from "zod";

const pageMaximum = 200;
// Identifier and type lengths count UTF-16 code units. Storage indexes an id's
// order key at 4 bytes per unit beside a type key of the same width, which keeps
// every index entry under PostgreSQL's 2704-byte B-tree limit.
export const LIMITS = {
  pageDefault: pageMaximum,
  pageMaximum,
  requestBodyBytes: 1024 * 1024,
  requestContextBytes: 16_384,
  jsonDepth: 128,
  idLength: 256,
  // A channel id is minted by the scope, never written by a client, and
  // carries what opened the channel, so it runs to a URL path's budget.
  channelIdLength: 4096,
  typeLength: 256,
} as const;

export const HTTP_STATUS = {
  OK: 200,
  CREATED: 201,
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
  TOO_MANY_REQUESTS: 429,
  INTERNAL_SERVER_ERROR: 500,
  BAD_GATEWAY: 502,
  SERVICE_UNAVAILABLE: 503,
} as const;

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
const typeSchema = tokenSchema.max(LIMITS.typeLength);
const absoluteUriSchema = z
  .string()
  .regex(/^[A-Za-z][A-Za-z0-9+.-]*:[^\s]+$/u)
  .refine((value) => URL.canParse(value));
const timestampSchema = z.iso.datetime();

export const resourceIdSchema = z
  .string()
  .min(1)
  .max(LIMITS.idLength)
  .refine(
    (value) =>
      value.isWellFormed() &&
      value
        .split("/")
        .every(
          (segment) =>
            segment !== "" &&
            segment !== "." &&
            segment !== ".." &&
            !/[\\\p{Cc}]/u.test(segment),
        ),
  )
  .brand<"ResourceId">();
export type ResourceId = z.infer<typeof resourceIdSchema>;

// A revision a caller names, to pin a read or guard a write.
export const revisionSchema = tokenSchema.brand<"Revision">();
export type Revision = z.infer<typeof revisionSchema>;

// Where a paged read resumes, as the store that served the page minted it.
export const pageCursorSchema = tokenSchema.brand<"PageCursor">();
export type PageCursor = z.infer<typeof pageCursorSchema>;

export const pageLimitSchema = z
  .int()
  .min(1)
  .max(LIMITS.pageMaximum)
  .brand<"PageLimit">();
export type PageLimit = z.infer<typeof pageLimitSchema>;
export const defaultPageLimit: PageLimit = pageLimitSchema.parse(
  LIMITS.pageDefault,
);

// The key a create names so a retry replays the first create's outcome.
export const idempotencyKeySchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,256}$/u)
  .brand<"IdempotencyKey">();
export type IdempotencyKey = z.infer<typeof idempotencyKeySchema>;

export const resourceRefSchema = z
  .strictObject({
    scope: z.union([absoluteUriSchema, z.literal("uri"), z.null()]).optional(),
    id: tokenSchema,
    rev: tokenSchema.optional(),
  })
  .refine(
    (ref) => ref.scope !== "uri" || absoluteUriSchema.safeParse(ref.id).success,
    { path: ["id"], error: "A URI-scoped id must be an absolute URI" },
  )
  .readonly();
export type ResourceRef = z.infer<typeof resourceRefSchema>;

const principalInputSchema = z.strictObject({
  id: absoluteUriSchema,
  displayName: z.string().optional(),
  roles: z.array(z.string()).readonly().optional(),
});

const principalSchema = principalInputSchema
  .extend({
    basis: tokenSchema,
    authority: absoluteUriSchema.optional(),
  })
  .readonly();

export const provenanceInputSchema = z
  .strictObject({
    principals: z.array(principalInputSchema.readonly()).readonly().optional(),
    message: z.string().optional(),
    metadata: metadataSchema.optional(),
  })
  .readonly();
export type ProvenanceInput = z.infer<typeof provenanceInputSchema>;

const provenanceSchema = z
  .strictObject({
    principals: z.array(principalSchema).readonly(),
    inception: z.enum(["create", "import", "revive", "unknown"]),
    committedAt: timestampSchema,
    previousRevision: tokenSchema.optional(),
    message: z.string().optional(),
    metadata: metadataSchema.optional(),
  })
  .readonly();
export type Provenance = z.infer<typeof provenanceSchema>;

const liveBodySchema = jsonValueSchema.refine(
  (value) => value !== null,
  "a live resource body cannot be null",
);

const writableResourceObject = z.strictObject({
  type: typeSchema,
  authority: resourceRefSchema.optional(),
  body: liveBodySchema,
  metadata: metadataSchema.optional(),
});

export const writableResourceSchema = writableResourceObject.readonly();
// The members a write may set; every other resource member is service-managed.
export const WRITABLE_MEMBERS: ReadonlySet<string> = new Set(
  Object.keys(writableResourceObject.shape),
);
export type WritableResource = z.infer<typeof writableResourceSchema>;

export const requestedIdSchema = z
  .strictObject({
    kind: z.enum(["exact", "prefix"]),
    value: resourceIdSchema,
  })
  .readonly();
export type RequestedId = z.infer<typeof requestedIdSchema>;

const storageClassSchema = z.enum(["durable", "ephemeral", "intrinsic"]);

const resourceObject = writableResourceObject.extend({
  id: resourceRefSchema,
  provenance: provenanceSchema.optional(),
  createdAt: timestampSchema.optional(),
  storageClass: storageClassSchema.optional(),
});

export const resourceSchema = z.union([
  resourceObject.extend({ retired: z.literal(false).optional() }).readonly(),
  resourceObject
    .extend({ retired: z.literal(true), body: z.null() })
    .readonly(),
]);
export type Resource = z.infer<typeof resourceSchema>;

// The descriptor of a channel an enumeration or a history opened.
export const channelDescriptorSchema = resourceObject
  .extend({
    id: z
      .strictObject({ id: z.string().min(1).max(LIMITS.channelIdLength) })
      .readonly(),
  })
  .readonly();
export type ChannelDescriptor = z.infer<typeof channelDescriptorSchema>;

export const deleteResultSchema = z
  .strictObject({
    rev: tokenSchema.optional(),
    cascaded: z.array(resourceRefSchema).readonly(),
    dryRun: z.boolean(),
  })
  .readonly();

const jsonPointerSchema = z.string().regex(/^(?:\/(?:[^~]|~[01])*)?$/u);
const localNameSchema = z.string().regex(/^[A-Za-z][A-Za-z0-9_-]*$/u);
export const selectorSchema = z
  .strictObject({
    include: z.array(jsonPointerSchema).readonly().optional(),
    omit: z.array(jsonPointerSchema).readonly().optional(),
    expand: z.array(localNameSchema).readonly().optional(),
  })
  .readonly();

export const jsonPatchSchema = z
  .array(
    z.discriminatedUnion("op", [
      z
        .strictObject({
          op: z.literal("add"),
          path: jsonPointerSchema,
          value: jsonValueSchema,
        })
        .readonly(),
      z
        .strictObject({ op: z.literal("remove"), path: jsonPointerSchema })
        .readonly(),
      z
        .strictObject({
          op: z.literal("replace"),
          path: jsonPointerSchema,
          value: jsonValueSchema,
        })
        .readonly(),
      z
        .strictObject({
          op: z.literal("move"),
          path: jsonPointerSchema,
          from: jsonPointerSchema,
        })
        .readonly(),
      z
        .strictObject({
          op: z.literal("copy"),
          path: jsonPointerSchema,
          from: jsonPointerSchema,
        })
        .readonly(),
      z
        .strictObject({
          op: z.literal("test"),
          path: jsonPointerSchema,
          value: jsonValueSchema,
        })
        .readonly(),
    ]),
  )
  .readonly();
export type JsonPatch = z.infer<typeof jsonPatchSchema>;

// A type reference: a type path, qualified by the authority that defines it
// when present. Without one it names the path under any authority.
const typeRefSchema = z
  .strictObject({
    authority: resourceRefSchema.optional(),
    type: resourceIdSchema,
  })
  .readonly();
export type TypeRef = z.infer<typeof typeRefSchema>;

// `is-a` holds for the type and every type that refines it, `exact` for the type alone.
const TYPE_MATCHES = ["exact", "is-a"] as const;
export type TypeMatch = (typeof TYPE_MATCHES)[number];
export const DEFAULT_TYPE_MATCH: TypeMatch = "is-a";

const fieldPathSchema = z
  .tuple([
    z.enum([
      "id",
      "type",
      "authority",
      "body",
      "metadata",
      "provenance",
      "createdAt",
      "storageClass",
      "retired",
    ]),
  ])
  .rest(z.string())
  .readonly();

export const filterSchema = z
  .array(
    z.discriminatedUnion("kind", [
      z
        .strictObject({
          kind: z.literal("compare"),
          field: fieldPathSchema,
          op: z.enum(["eq", "ne", "lt", "le", "gt", "ge", "in"]),
          value: jsonValueSchema,
        })
        .readonly()
        .refine(
          (value) => value.op !== "in" || Array.isArray(value.value),
          "'in' requires an array",
        ),
      z
        .strictObject({ kind: z.literal("has"), field: fieldPathSchema })
        .readonly(),
      z
        .strictObject({ kind: z.literal("missing"), field: fieldPathSchema })
        .readonly(),
      z
        .strictObject({
          kind: z.literal("is-type"),
          type: typeRefSchema,
          match: z.enum(TYPE_MATCHES).optional(),
        })
        .readonly(),
    ]),
  )
  .readonly();
export type Filter = z.infer<typeof filterSchema>;

export const faultSchema = z
  .strictObject({
    code: z.enum([
      "malformed-request",
      "invalid-parameter",
      "unauthenticated",
      "forbidden",
      "resource-not-found",
      "resource-erased",
      "revision-mismatch",
      "precondition-failed",
      "identity-taken",
      "referential-integrity",
      "validation-failed",
      "cursor-expired",
      "request-too-large",
      "limit-exceeded",
      "rate-limited",
      "capability-not-supported",
      "channel-not-pullable",
      "channel-not-pushable",
      "unsupported-media-type",
      "temporarily-unavailable",
    ]),
    detail: z.string().optional(),
  })
  .readonly();
export type Fault = z.infer<typeof faultSchema>;

const changeObject = z.strictObject({
  ordinal: z.int().positive(),
  at: timestampSchema,
  transaction: tokenSchema,
  cause: tokenSchema.optional(),
  subject: resourceRefSchema,
  subjectType: typeSchema,
  subjectAuthority: resourceRefSchema.optional(),
});

export const changeEventSchema = z.discriminatedUnion("kind", [
  changeObject
    .extend({ kind: z.literal("created"), representation: resourceSchema })
    .readonly(),
  changeObject
    .extend({
      kind: z.literal("updated"),
      content: z
        .strictObject({
          kind: z.literal("full"),
          representation: resourceSchema,
        })
        .readonly(),
    })
    .readonly(),
  changeObject
    .extend({ kind: z.literal("deleted"), provenance: provenanceSchema })
    .readonly(),
]);
export type ChangeEvent = z.infer<typeof changeEventSchema>;
