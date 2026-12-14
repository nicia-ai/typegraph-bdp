import { z } from "zod";

import type {
  Filter,
  IdempotencyKey,
  JsonPatch,
  Metadata,
  PageCursor,
  PageLimit,
  RequestedId,
  Revision,
  WritableResource,
} from "../contracts.ts";
import {
  filterSchema,
  idempotencyKeySchema,
  jsonPatchSchema,
  LIMITS,
  metadataSchema,
  pageCursorSchema,
  pageLimitSchema,
  provenanceInputSchema,
  requestedIdSchema,
  resourceIdSchema,
  revisionSchema,
  selectorSchema,
  WRITABLE_MEMBERS,
  writableResourceSchema,
} from "../contracts.ts";
import type { ResourceProjection } from "../domain/selector.ts";
import { parseJson, parseJsonWith, parseWith } from "../parsing.ts";
import type { Result } from "../result.ts";
import { assertNever, err, ok } from "../result.ts";
import type {
  DeleteMode,
  ExpectRevision,
  PutGuards,
  WriteContext,
  WriteGuards,
} from "../store.ts";
import { readBodyText } from "./body.ts";
import { invalid, malformed, problem } from "./responses.ts";

export type Input<T> = Result<T, Response>;

const contextHeaders = ["BDP-Cause", "BDP-Provenance", "BDP-Metadata"] as const;
const projections = ["select", "include", "omit", "expand"] as const;
const managedFields: ReadonlyArray<string> = [
  "id",
  "provenance",
  "createdAt",
  "storageClass",
  "retired",
];
const tokenPattern = /^[!-~]+$/u;
const entityTagPattern = /^"([!#-~\x80-\xFF]+)"$/u;
const unsignedIntegerPattern = /^[0-9]+$/u;

export function validateQuery(
  url: URL,
  allowed: ReadonlyArray<string>,
): Input<undefined> {
  for (const name of url.searchParams.keys()) {
    if (!allowed.includes(name))
      return err(malformed(`Unknown query parameter: ${name}`));
    if (url.searchParams.getAll(name).length > 1)
      return err(invalid(`Multiple values for ${name}`));
  }
  return ok(undefined);
}

const baselineSelectors = ["include", "omit", "expand"] as const;

// The baseline params carry comma-separated pointers whose leading "/" is optional.
function baselineList(url: URL, name: string): string[] | undefined {
  const raw = url.searchParams.get(name);
  if (raw === null) return undefined;
  return raw
    .split(",")
    .map((item) =>
      name === "expand" || item.startsWith("/") ? item : `/${item}`,
    );
}

// This scope declares no named references, and the envelope's `authority`, a
// name every scope knows, is always absolute here, so no name is expandable:
// an unknown and an unexpandable name alike are refused.
export function readSelector(url: URL): Input<ResourceProjection | undefined> {
  const select = url.searchParams.get("select");
  const baseline = baselineSelectors.filter((name) =>
    url.searchParams.has(name),
  );
  if (select !== null && baseline.length > 0)
    return err(
      invalid("select and baseline selector parameters are exclusive"),
    );
  if (select === null && baseline.length === 0) return ok(undefined);
  if (baseline.some((name) => url.searchParams.get(name) === ""))
    return err(invalid("A selector parameter needs at least one value"));
  const selector =
    select === null ?
      parseWith(selectorSchema, {
        include: baselineList(url, "include"),
        omit: baselineList(url, "omit"),
        expand: baselineList(url, "expand"),
      })
    : parseJsonWith(select, selectorSchema);
  if (!selector.ok) return err(invalid(selector.error));
  const [expansion] = selector.value.expand ?? [];
  if (expansion !== undefined)
    return err(invalid(`Unexpandable name: ${expansion}`));
  const { include, omit } = selector.value;
  return ok({ include, omit });
}

// The revision a `show` pins, if any.
export function readPin(url: URL): Input<Revision | undefined> {
  const raw = url.searchParams.get("revision");
  if (raw === null) return ok(undefined);
  const revision = revisionSchema.safeParse(raw);
  return revision.success ? ok(revision.data) : err(unpinnable());
}

export const unpinnable = (): Response =>
  invalid("Pinned revisions require a versioned scope and a nonempty revision");

export const intrinsicHistory = (): Response =>
  invalid("An intrinsic resource keeps no revision history to pin or page");

// The request that opens an enumeration or a history. Its selection and
// projection travel once, here, and a `limit` of 0 opens the channel alone.
// `transport` belongs to `pull` and is not read.
export function readOpening(options: {
  url: URL;
  operation: "enumerate" | "revisions";
  maxLimit: PageLimit;
}): Input<Readonly<{ limit: number }>> {
  const { url, operation, maxLimit } = options;
  const query = validateQuery(url, [
    "limit",
    "transport",
    ...projections,
    ...(operation === "enumerate" ? ["where", "sort"] : []),
  ]);
  if (!query.ok) return query;
  if (url.searchParams.has("sort"))
    return err(invalid("Server-side sort is not offered"));
  const raw = url.searchParams.get("limit");
  if (raw === null) return ok({ limit: maxLimit });
  const count = unsignedInteger(raw);
  if (count === undefined)
    return err(invalid("limit must be a nonnegative integer"));
  return ok({ limit: Math.min(count, maxLimit) });
}

export type PullControls = Readonly<{
  after?: PageCursor;
  from?: number;
  limit: PageLimit;
}>;

// A pull carries only a position and a window size: a cursor or a starting
// ordinal, never both, and neither to start at the channel's first item.
export function readPullControls(options: {
  url: URL;
  maxLimit: PageLimit;
}): Input<PullControls> {
  const { url, maxLimit } = options;
  const query = validateQuery(url, [
    "after",
    "from",
    "limit",
    "transport",
    ...projections,
    "filter",
    "where",
  ]);
  if (!query.ok) return query;
  if (url.searchParams.has("after") && url.searchParams.has("from"))
    return err(malformed("after and from are mutually exclusive"));
  if (
    [...projections, "filter", "where"].some((name) =>
      url.searchParams.has(name),
    )
  )
    return err(invalid("A pull carries no selection or projection"));
  const from = url.searchParams.get("from");
  const ordinal = from === null ? undefined : unsignedInteger(from);
  if (from !== null && ordinal === undefined)
    return err(invalid("from requires a nonnegative integer"));
  const limit = readPullLimit(url, maxLimit);
  if (!limit.ok) return limit;
  const after = url.searchParams.get("after");
  if (after === null)
    return ok({
      ...(ordinal === undefined ? {} : { from: ordinal }),
      limit: limit.value,
    });
  const cursor = pageCursorSchema.safeParse(after);
  return cursor.success ?
      ok({ after: cursor.data, limit: limit.value })
    : err(invalid("after must be a nonempty cursor"));
}

// An omitted limit fills the window to the most a pull allows. The most is a
// ceiling a pull pages past, so a larger limit clamps to it.
function readPullLimit(url: URL, maxLimit: PageLimit): Input<PageLimit> {
  const raw = url.searchParams.get("limit");
  if (raw === null) return ok(maxLimit);
  const count = unsignedInteger(raw);
  if (count === undefined || count < 1)
    return err(invalid("limit must be a positive integer"));
  const limit = pageLimitSchema.safeParse(count);
  return ok(limit.success && limit.data <= maxLimit ? limit.data : maxLimit);
}

function unsignedInteger(raw: string): number | undefined {
  const value = Number(raw);
  return unsignedIntegerPattern.test(raw) && Number.isSafeInteger(value) ?
      value
    : undefined;
}

export const readFilter = (raw: string | null): Input<Filter | undefined> =>
  readContextJson(raw, filterSchema);

function readIfMatch(request: Request): Input<ExpectRevision | undefined> {
  const match = request.headers.get("If-Match");
  if (match === null) return ok(undefined);
  const revision = revisionSchema.safeParse(entityTagPattern.exec(match)?.[1]);
  return revision.success ?
      ok({ kind: "revision", revision: revision.data })
    : err(invalid("If-Match requires one strong ETag"));
}

function readGuards(request: Request, url: URL): Input<WriteGuards> {
  const expect = readIfMatch(request);
  if (!expect.ok) return expect;
  const precondition = readFilter(url.searchParams.get("precondition"));
  if (!precondition.ok) return precondition;
  return ok({
    ...(expect.value === undefined ? {} : { expect: expect.value }),
    ...(precondition.value === undefined ?
      {}
    : { precondition: precondition.value }),
  });
}

export function readWriteGuards(options: {
  request: Request;
  url: URL;
  operation: "patch" | "delete";
}): Input<WriteGuards> {
  const { request, url, operation } = options;
  const query = validateQuery(url, [
    "precondition",
    ...(operation === "delete" ? ["dryRun", "cascade"] : []),
  ]);
  if (!query.ok) return query;
  if (request.headers.has("If-None-Match"))
    return err(malformed(`If-None-Match does not apply to ${operation}`));
  return readGuards(request, url);
}

export function readPutGuards(options: {
  request: Request;
  url: URL;
}): Input<PutGuards> {
  const { request, url } = options;
  const query = validateQuery(url, ["precondition", "revive"]);
  if (!query.ok) return query;
  const revive = readRevive(url);
  if (!revive.ok) return revive;
  const guards = readGuards(request, url);
  if (!guards.ok) return guards;
  const noneMatch = request.headers.get("If-None-Match");
  if (noneMatch === null) return guards;
  if (noneMatch !== "*") return err(invalid("If-None-Match requires *"));
  if (guards.value.expect !== undefined)
    return err(invalid("If-Match and If-None-Match are mutually exclusive"));
  return ok({ ...guards.value, expect: { kind: "absent" } });
}

// This scope advertises `revive: false`, so a put that asks to revive is
// refused rather than treated as an ordinary put.
function readRevive(url: URL): Input<undefined> {
  const revive = url.searchParams.get("revive");
  if (revive === null || revive === "false") return ok(undefined);
  return err(
    invalid(
      revive === "true" ?
        "revive is not offered"
      : "revive must be true or false",
    ),
  );
}

export function readDeleteMode(url: URL): Input<DeleteMode> {
  const dryRun = url.searchParams.get("dryRun");
  const cascade = url.searchParams.get("cascade");
  if (cascade !== null && cascade !== "false")
    return err(invalid("cascade is unsupported"));
  if (dryRun === null || dryRun === "false") return ok("commit");
  if (dryRun === "true") return ok("dry-run");
  return err(invalid("dryRun must be true or false"));
}

export function readWriteContext(
  request: Request,
  cause: string,
): Input<WriteContext> {
  const context = contextHeaders
    .map((header) => request.headers.get(header) ?? "")
    .join("");
  if (new TextEncoder().encode(context).length > LIMITS.requestContextBytes) {
    return err(
      problem({
        code: "request-too-large",
        detail: `Request context exceeds ${String(LIMITS.requestContextBytes)} bytes`,
      }),
    );
  }
  const provenance = readContextJson(
    request.headers.get("BDP-Provenance"),
    provenanceInputSchema,
  );
  if (!provenance.ok) return provenance;
  const metadata = readMetadata(request.headers.get("BDP-Metadata"));
  if (!metadata.ok) return metadata;
  return ok({
    cause,
    ...(provenance.value === undefined ? {} : { provenance: provenance.value }),
    ...(metadata.value === undefined ? {} : { metadata: metadata.value }),
  });
}

export function readIdempotencyKey(
  request: Request,
): Input<IdempotencyKey | undefined> {
  const raw = request.headers.get("Idempotency-Key");
  if (raw === null) return ok(undefined);
  const key = idempotencyKeySchema.safeParse(raw);
  return key.success ?
      ok(key.data)
    : err(
        invalid(
          "Idempotency-Key must contain 1–256 ASCII letters, digits, underscores, or hyphens",
        ),
      );
}

function readContextJson<S extends z.ZodType>(
  raw: string | null,
  schema: S,
): Input<z.output<S> | undefined> {
  if (raw === null) return ok(undefined);
  const parsed = parseJsonWith(raw, schema);
  return parsed.ok ? ok(parsed.value) : err(invalid(parsed.error));
}

// Metadata is part of the representation, so a number it would round fails
// validation, as one in a body does.
function readMetadata(raw: string | null): Input<Metadata | undefined> {
  if (raw === null) return ok(undefined);
  const json = parseJson(raw);
  if (!json.ok && json.error.kind === "precision")
    return err(
      problem({ code: "validation-failed", detail: json.error.message }),
    );
  return readContextJson(raw, metadataSchema);
}

// The cause a reply carries: the caller's when it is a single bare token, and
// otherwise a minted one. A malformed caller cause is refused, and the refusal
// carries the minted cause.
export type Cause =
  | Readonly<{ kind: "supplied"; id: string }>
  | Readonly<{ kind: "minted"; id: string }>
  | Readonly<{ kind: "refused"; id: string; refusal: Response }>;
export function readCause(headers: Headers, mintedCause: string): Cause {
  const cause = headers.get("BDP-Cause");
  if (cause === null) return { kind: "minted", id: mintedCause };
  if (!tokenPattern.test(cause) || cause.includes(","))
    return {
      kind: "refused",
      id: mintedCause,
      refusal: invalid("BDP-Cause requires a single bare token"),
    };
  return { kind: "supplied", id: cause };
}

// A well-formed body the provider cannot hold is not a malformed body: a
// number it would round, refused rather than altered, and nesting it will not
// walk both fail validation.
export async function readJsonBody(
  request: Request,
  malformedDetail?: string,
): Promise<Input<unknown>> {
  const text = await readBodyText(request);
  if (!text.ok) return text;
  const raw = parseJson(text.value);
  if (raw.ok) return raw;
  const { kind, message } = raw.error;
  switch (kind) {
    case "syntax":
      return err(malformed(malformedDetail ?? message));
    case "precision":
    case "depth":
      return err(problem({ code: "validation-failed", detail: message }));
    default:
      return assertNever(kind);
  }
}

const writeBodySchema = z
  .custom<Readonly<Record<string, unknown>>>(
    (value: unknown) =>
      typeof value === "object" && value !== null && !Array.isArray(value),
  )
  .readonly();

export async function readWriteBody(options: {
  request: Request;
  operation: "create" | "put";
}): Promise<Input<{ resource: WritableResource; requestedId?: RequestedId }>> {
  const { request, operation } = options;
  const raw = await readJsonBody(request, "Expected a JSON write body");
  if (!raw.ok) return raw;
  const input = writeBodySchema.safeParse(raw.value);
  if (!input.success) return err(malformed("Expected a JSON write object"));
  const { requestedId, ...resource } = input.data;
  if (operation === "create") {
    const supplied = managedFields.find((field) =>
      Object.hasOwn(resource, field),
    );
    if (supplied !== undefined)
      return err(invalid(`${supplied} is managed by the service`));
  }
  const writableFields: [string, unknown][] = [];
  for (const [field, value] of Object.entries(resource)) {
    if (managedFields.includes(field)) continue;
    if (!WRITABLE_MEMBERS.has(field))
      return err(invalid(`Unknown write body member: ${field}`));
    writableFields.push([field, value]);
  }
  const writable = parseWith(
    writableResourceSchema,
    Object.fromEntries(writableFields),
  );
  if (!writable.ok)
    return err(problem({ code: "validation-failed", detail: writable.error }));
  if (requestedId === undefined) return ok({ resource: writable.value });
  if (operation === "put")
    return err(invalid("requestedId applies only to create"));
  const proposal = parseWith(requestedIdSchema, requestedId);
  if (!proposal.ok) return err(invalid(proposal.error));
  const segments = proposal.value.value.split("/");
  if (segments.includes("-"))
    return err(invalid("A literal hyphen identity segment requires %2D"));
  const identity = resourceIdSchema.parse(
    segments
      .map((segment) => (segment.toLowerCase() === "%2d" ? "-" : segment))
      .join("/"),
  );
  return ok({
    resource: writable.value,
    requestedId: { kind: proposal.value.kind, value: identity },
  });
}

export async function readPatch(request: Request): Promise<Input<JsonPatch>> {
  const mediaType = request.headers
    .get("content-type")
    ?.split(";")[0]
    ?.trim()
    .toLowerCase();
  if (mediaType !== "application/json-patch+json") {
    return err(
      problem({
        code: "unsupported-media-type",
        detail: "PATCH requires application/json-patch+json",
      }),
    );
  }
  const raw = await readJsonBody(request);
  if (!raw.ok) return raw;
  const parsed = parseWith(jsonPatchSchema, raw.value);
  return parsed.ok ? parsed : err(malformed(parsed.error));
}
