import { z } from "zod";

import type {
  Filter,
  JsonPatch,
  RequestedId,
  WritableResource,
} from "../contracts.ts";
import {
  filterSchema,
  HTTP_STATUS,
  jsonPatchSchema,
  metadataSchema,
  provenanceInputSchema,
  requestedIdSchema,
  resourceIdSchema,
  selectorSchema,
  writableResourceSchema,
} from "../contracts.ts";
import type { ResourceProjection } from "../domain/selector.ts";
import { describeIssues, parseJson, parseJsonWith } from "../parsing.ts";
import type { Result } from "../result.ts";
import { err, ok } from "../result.ts";
import type {
  DeleteMode,
  ExpectRevision,
  PutGuards,
  WriteContext,
  WriteGuards,
} from "../store.ts";
import { invalid, malformed, problem } from "./responses.ts";
import { readTransport } from "./transport.ts";

export type Input<T> = Result<T, Response>;

const contextHeaders = ["BDP-Cause", "BDP-Provenance", "BDP-Metadata"] as const;
const projections = ["select", "include", "omit", "expand"] as const;
const readControls = ["after", "limit", "format"] as const;
const managedFields = [
  "id",
  "provenance",
  "createdAt",
  "storageClass",
  "retired",
] as const;
const tokenPattern = /^[!-~]+$/u;
const entityTagPattern = /^"([!#-~\x80-\xFF]+)"$/u;
const idempotencyKeyPattern = /^[A-Za-z0-9_-]{1,256}$/u;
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

// This scope declares no named references, so every `expand` name is refused.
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
  const parsed =
    select === null ?
      selectorSchema.safeParse({
        include: baselineList(url, "include"),
        omit: baselineList(url, "omit"),
        expand: baselineList(url, "expand"),
      })
    : undefined;
  const selector =
    parsed === undefined ? parseJsonWith(select ?? "", selectorSchema)
    : parsed.success ? ok(parsed.data)
    : err(describeIssues(parsed.error));
  if (!selector.ok) return err(invalid(selector.error));
  const [expansion] = selector.value.expand ?? [];
  if (expansion !== undefined)
    return err(invalid(`Unknown expansion: ${expansion}`));
  const { include, omit } = selector.value;
  return ok({ include, omit });
}

export function readGetOptions(
  url: URL,
  revisionModel: "versioned" | "unversioned",
): Input<{ revision?: string }> {
  const query = validateQuery(url, ["revision", ...projections]);
  if (!query.ok) return query;
  const revision = url.searchParams.get("revision");
  if (revision === null) return ok({});
  if (revision.length === 0 || revisionModel === "unversioned") {
    return err(
      invalid(
        "Pinned revisions require a versioned scope and a nonempty revision",
      ),
    );
  }
  return ok({ revision });
}

type PageControls = Readonly<{ after?: string; from?: number; limit?: number }>;
export function readPageControls(options: {
  request: Request;
  url: URL;
  mode: "list" | "revisions" | "pull";
  transport?: ReturnType<typeof readTransport>;
  maxLimit?: number;
}): Input<PageControls> {
  const { request, url, mode, maxLimit } = options;
  const query = validateQuery(url, [
    ...readControls,
    ...projections,
    "from",
    "filter",
    "where",
    ...(mode === "list" ? ["sort"] : []),
  ]);
  if (!query.ok) return query;
  if (url.searchParams.has("after") && url.searchParams.has("from")) {
    return err(malformed("after and from are mutually exclusive"));
  }
  if (
    (mode === "pull" &&
      projections.some((name) => url.searchParams.has(name))) ||
    url.searchParams.has("filter") ||
    url.searchParams.has("sort") ||
    (mode !== "list" && url.searchParams.has("where"))
  ) {
    return err(invalid("This read option is unsupported"));
  }
  const transport = options.transport ?? readTransport(request, url);
  if (!transport.ok) return transport;
  if (transport.value !== "page")
    return err(invalid("Only page format is supported"));
  const after = url.searchParams.get("after");
  if (after === "") return err(invalid("after must be a nonempty cursor"));
  const from = url.searchParams.get("from");
  const ordinal = from === null ? undefined : unsignedInteger(from);
  if (from !== null && (mode !== "pull" || ordinal === undefined)) {
    return err(invalid("from requires a nonnegative integer on a changefeed"));
  }
  const rawLimit = url.searchParams.get("limit");
  const limit = rawLimit === null ? undefined : unsignedInteger(rawLimit);
  if (rawLimit !== null) {
    if (limit === undefined || limit < 1) {
      return err(invalid("limit must be a positive integer"));
    }
    if (maxLimit !== undefined && limit > maxLimit) {
      return err(
        problem({
          code: "limit-exceeded",
          detail: `limit must be at most ${maxLimit}`,
        }),
      );
    }
  }
  return ok({
    ...(after === null ? {} : { after }),
    ...(ordinal === undefined ? {} : { from: ordinal }),
    ...(limit === undefined ? {} : { limit }),
  });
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
  const revision = entityTagPattern.exec(match)?.[1];
  return revision === undefined ?
      err(invalid("If-Match requires one strong ETag"))
    : ok({ kind: "revision", revision });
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
  const query = validateQuery(url, ["precondition"]);
  if (!query.ok) return query;
  const guards = readGuards(request, url);
  if (!guards.ok) return guards;
  const noneMatch = request.headers.get("If-None-Match");
  if (noneMatch === null) return guards;
  if (noneMatch !== "*") return err(invalid("If-None-Match requires *"));
  if (guards.value.expect !== undefined)
    return err(invalid("If-Match and If-None-Match are mutually exclusive"));
  return ok({ ...guards.value, expect: { kind: "absent" } });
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
  if (new TextEncoder().encode(context).length > 16_384) {
    return err(
      problem({
        code: "request-too-large",
        detail: "Request context exceeds 16384 bytes",
      }),
    );
  }
  const provenance = readContextJson(
    request.headers.get("BDP-Provenance"),
    provenanceInputSchema,
  );
  if (!provenance.ok) return provenance;
  const metadata = readContextJson(
    request.headers.get("BDP-Metadata"),
    metadataSchema,
  );
  if (!metadata.ok) return metadata;
  return ok({
    cause,
    ...(provenance.value === undefined ? {} : { provenance: provenance.value }),
    ...(metadata.value === undefined ? {} : { metadata: metadata.value }),
  });
}

export function readIdempotencyKey(
  request: Request,
): Input<string | undefined> {
  const key = request.headers.get("Idempotency-Key");
  if (key === null) return ok(undefined);
  return idempotencyKeyPattern.test(key) ?
      ok(key)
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

// The cause a reply carries: the caller's when it is a single bare token, and
// otherwise the minted one, with the refusal of a malformed caller cause.
export type Cause = Readonly<{ id: string; refusal?: Response }>;
export function readCause(headers: Headers, mintedCause: string): Cause {
  const cause = headers.get("BDP-Cause");
  if (cause === null) return { id: mintedCause };
  if (!tokenPattern.test(cause) || cause.includes(","))
    return {
      id: mintedCause,
      refusal: invalid("BDP-Cause requires a single bare token"),
    };
  return { id: cause };
}

// A number the provider cannot hold is a validation failure, not a malformed body.
async function readJsonBody(
  request: Request,
  malformedDetail?: string,
): Promise<Input<unknown>> {
  const raw = parseJson(await request.text());
  if (raw.ok) return raw;
  const { kind, message } = raw.error;
  return err(
    kind === "precision" ?
      problem({ code: "validation-failed", detail: message })
    : malformed(malformedDetail ?? message),
  );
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
  const knownManaged: ReadonlyArray<string> = managedFields;
  const writableFields = Object.entries(resource).filter(
    ([field]) => !knownManaged.includes(field),
  );
  if (operation === "create") {
    const supplied = managedFields.find((field) =>
      Object.hasOwn(resource, field),
    );
    if (supplied !== undefined)
      return err(invalid(`${supplied} is managed by the service`));
  }
  for (const [field] of writableFields) {
    if (!["type", "authority", "body", "metadata"].includes(field)) {
      return err(invalid(`Unknown write body member: ${field}`));
    }
  }
  const writable = writableResourceSchema.safeParse(
    Object.fromEntries(writableFields),
  );
  if (!writable.success) {
    return err(
      problem({
        code: "validation-failed",
        detail: describeIssues(writable.error),
      }),
    );
  }
  if (requestedId === undefined) return ok({ resource: writable.data });
  if (operation === "put")
    return err(invalid("requestedId applies only to create"));
  const proposal = requestedIdSchema.safeParse(requestedId);
  if (!proposal.success) return err(invalid(describeIssues(proposal.error)));
  const segments = proposal.data.value.split("/");
  if (segments.includes("-"))
    return err(invalid("A literal hyphen identity segment requires %2D"));
  const identity = resourceIdSchema.parse(
    segments
      .map((segment) => (segment.toLowerCase() === "%2d" ? "-" : segment))
      .join("/"),
  );
  return ok({
    resource: writable.data,
    requestedId: { kind: proposal.data.kind, value: identity },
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
      problem(
        {
          code: "invalid-parameter",
          detail: "PATCH requires application/json-patch+json",
        },
        HTTP_STATUS.UNSUPPORTED_MEDIA_TYPE,
      ),
    );
  }
  const raw = await readJsonBody(request);
  if (!raw.ok) return raw;
  const parsed = jsonPatchSchema.safeParse(raw.value);
  return parsed.success ?
      ok(parsed.data)
    : err(malformed(describeIssues(parsed.error)));
}
