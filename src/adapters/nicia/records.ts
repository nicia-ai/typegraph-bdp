import {
  type Fault,
  HTTP_STATUS,
  isLive,
  type JsonValue,
  type LiveResource,
  type Resource,
} from "../../contracts.ts";
import { toJsonObject } from "../../domain/json.ts";
import { inWindow, type ListWindow } from "../../domain/sort.ts";
import { isUpstreamFault, UpstreamError } from "../../errors.ts";
import { err, ok, type Result } from "../../result.ts";
import {
  type BrainClient,
  read,
  refusalFault,
  refusalOf,
  SERVICE,
  unexpected,
} from "./client.ts";
import { editOf } from "./edit.ts";
import { needsReview } from "./package.ts";
import { RECORD } from "./types.ts";
import {
  type NiciaRecord,
  niciaRecordId,
  pointEnvelope,
  queryEnvelope,
  type ReadContext,
  writeEnvelope,
} from "./wire.ts";

// Brain records as resources, read and written one at a time.

// The most a page holds when each record comes with its text.
const QUERY_PAGE = 25;
// The most resources one List holds in memory. Any window of it can be read.
export const RESULT_MAXIMUM = 2000;
const REVIEW_REQUIRED = "review_required";
// The conflicts that say the record is not in the state it was read in. Nicia
// may give none for a stale token.
const MOVED: ReadonlySet<string | undefined> = new Set([
  undefined,
  "record_exists",
  "token_stale",
  "token_unrecognized",
]);

// A record as one read served it, with the token that guards a write to it.
export type Served = Readonly<{ token: string; resource: LiveResource }>;

// The record changed after it was read and before it was written. Nothing was
// written, so the Call can run again over what is there now.
export class RecordMovedError extends UpstreamError {
  readonly detail: string;

  constructor(detail: string) {
    super(SERVICE, "The record moved while it was written.");
    this.name = "RecordMovedError";
    this.detail = detail;
  }
}

export type Records = Readonly<{
  find: (id: string) => Promise<Served | undefined>;
  // The records a window takes, in ID order. A Brain pages from its first
  // record alone, so this reads every page up to the last one needed.
  within: (
    window: ListWindow & Readonly<{ limit: number }>,
  ) => Promise<ReadonlyArray<LiveResource>>;
}>;

function servedRecord(
  { id, token, ...body }: NiciaRecord,
  { receipt, staged, warnings }: ReadContext,
): Served {
  return {
    token,
    resource: {
      id: { id },
      ...RECORD,
      body: toJsonObject(body),
      metadata: toJsonObject({ nicia: { receipt, staged, warnings } }),
    },
  };
}

export function recordsOf({ send }: BrainClient): Records {
  return {
    async find(id) {
      if (!niciaRecordId.safeParse(id).success) return undefined;
      const response = await send({ method: "GET", path: `/records/${id}` });
      if (response.status === HTTP_STATUS.NOT_FOUND) {
        await response.body?.cancel().catch(() => undefined);
        return undefined;
      }
      if (response.status !== HTTP_STATUS.OK)
        throw await unexpected(response, "Record");
      const { record, ...context } = (
        await read(response, pointEnvelope, "Record")
      ).data;
      if (record.id !== id)
        throw new UpstreamError(
          SERVICE,
          "Record response did not match the requested representation.",
        );
      return servedRecord(record, context);
    },
    async within(window) {
      const { after, matching, limit } = window;
      const isWhole = after === undefined && matching === undefined;
      const found: LiveResource[] = [];
      for (let cursor: string | undefined; ;) {
        const response = await send({
          method: "POST",
          path: "/query",
          body: {
            documents: false,
            includeBody: true,
            limit:
              isWhole ? Math.min(QUERY_PAGE, limit - found.length) : QUERY_PAGE,
            ...(cursor === undefined ? {} : { cursor }),
          },
        });
        if (response.status !== HTTP_STATUS.OK)
          throw await unexpected(response, "Query");
        const { records, nextCursor, ...context } = (
          await read(response, queryEnvelope, "Query")
        ).data;
        found.push(
          ...inWindow(
            records.map((record) => servedRecord(record, context).resource),
            { ...window, limit: limit - found.length },
          ),
        );
        if (nextCursor === undefined || found.length >= limit) return found;
        if (nextCursor === cursor)
          throw new UpstreamError(SERVICE, "Query answered one page twice.");
        cursor = nextCursor;
      }
    },
  };
}

type RecordWrite = Readonly<{
  id: string;
  method: "PATCH" | "DELETE";
  headers: Readonly<Record<string, string>>;
  body?: JsonValue;
}>;

// The conditional request that leaves a resource as given, or `undefined` when
// it already is.
function writeOf(
  resource: Resource,
  prior: Served | undefined,
): Result<RecordWrite | undefined, Fault> {
  const { id } = resource.id;
  const guard: Readonly<Record<string, string>> =
    prior === undefined ?
      { "if-none-match": "*" }
    : { "if-match": `"${prior.token}"` };
  if (!isLive(resource))
    return prior === undefined ?
        err({
          code: "validation-failed",
          detail: `${id} is no record, so it cannot be deleted`,
        })
      : ok({ id, method: "DELETE", headers: guard });
  const edit = editOf({
    id,
    after: resource,
    ...(prior === undefined ? {} : { before: prior.resource }),
  });
  if (!edit.ok) return edit;
  if (Object.keys(edit.value).length > 0)
    return ok({ id, method: "PATCH", headers: guard, body: edit.value });
  return prior === undefined ?
      err({
        code: "validation-failed",
        detail: "A new record needs a kind, a label, a field or a link",
      })
    : ok(undefined);
}

type Written = Readonly<{
  token: string | undefined;
  change: Readonly<{
    id?: string | undefined;
    status: string;
    reason?: string | undefined;
  }>;
}>;

// `refuse` writes only what policy admits now; `require` leaves the write
// waiting whatever policy says.
async function sendWrite(
  { send }: BrainClient,
  write: RecordWrite,
  review: "refuse" | "require",
): Promise<Result<Written, Fault>> {
  const { id, ...request } = write;
  const response = await send({
    ...request,
    path: `/records/${id}`,
    query: { review: review === "refuse" ? "refuse" : "required" },
  });
  if (response.status !== HTTP_STATUS.OK) {
    const refusal = await refusalOf(response);
    const fault = refusalFault(refusal);
    if (fault !== undefined) return err(fault);
    const { reason, detail, status } = refusal;
    if (reason === REVIEW_REQUIRED) return err(needsReview);
    if (status === HTTP_STATUS.NOT_FOUND || MOVED.has(reason))
      throw new RecordMovedError(detail);
    return err({ code: "validation-failed", detail });
  }
  const { record, change } = (await read(response, writeEnvelope, "Write"))
    .data;
  return change.status === "rejected" ?
      err({
        code: "forbidden",
        detail: change.reason ?? "This Brain's policy rejects this write",
      })
    : ok({ token: record?.token, change });
}

export type RecordWriter = Readonly<{
  store: (resource: Resource) => Promise<Result<Resource, Fault>>;
  // The ID of the change that now waits.
  hold: (resource: Resource) => Promise<Result<string, Fault>>;
}>;

export function recordWriterOf(
  client: BrainClient,
  input: Readonly<{
    records: Records;
    // What this Call read each record as.
    priorOf: (id: string) => Served | undefined;
  }>,
): RecordWriter {
  const { records, priorOf } = input;
  return {
    async store(resource) {
      const prior = priorOf(resource.id.id);
      const write = writeOf(resource, prior);
      if (!write.ok) return write;
      if (write.value === undefined) return ok(prior?.resource ?? resource);
      const written = await sendWrite(client, write.value, "refuse");
      if (!written.ok) return written;
      const { change, token } = written.value;
      if (change.status !== "applied")
        return err({
          code: "upstream-failure",
          detail: `Nicia left this write waiting as change ${change.id ?? "unknown"} instead of refusing it`,
        });
      return isLive(resource) ?
          reread(records, { id: resource.id.id, token })
        : ok(resource);
    },
    async hold(resource) {
      const write = writeOf(resource, priorOf(resource.id.id));
      if (!write.ok) return write;
      if (write.value === undefined)
        return err({
          code: "validation-failed",
          detail: "This write changes nothing, so there is nothing to propose",
        });
      const written = await sendWrite(client, write.value, "require");
      if (!written.ok) return written;
      const { status, id } = written.value.change;
      return status === "staged" && id !== undefined ?
          ok(id)
        : err({
            code: "upstream-failure",
            detail: `Nicia answered a proposed write with ${status}`,
          });
    },
  };
}

// The record as the write left it. One that has moved again since is not what
// the Call made.
async function reread(
  records: Records,
  { id, token }: Readonly<{ id: string; token: string | undefined }>,
): Promise<Result<Resource, Fault>> {
  try {
    const served = await records.find(id);
    if (served !== undefined && served.token === token)
      return ok(served.resource);
  } catch (cause) {
    if (!isUpstreamFault(cause)) throw cause;
  }
  return err({
    code: "committed-result-unavailable",
    detail: `${id} was written, but could not be read back as this write left it`,
  });
}
