import {
  type Fault,
  isLive,
  type PageCursor,
  pageCursorSchema,
  type ResourceId,
  resourceIdSchema,
  type Revision,
  revisionSchema,
  type Selector,
  selectorSchema,
} from "../contracts.ts";
import type { TransferFormat } from "../contracts/model.ts";
import { invalid } from "../domain/fault.ts";
import { presentResource } from "../domain/presentation.ts";
import { localUrl } from "../domain/resource-url.ts";
import { selectResource } from "../engine/selection.ts";
import { parseJsonWith } from "../parsing.ts";
import { err, ok, type Result } from "../result.ts";
import { serviceLink } from "./discovery.ts";
import type { Answer, Exchange } from "./exchange.ts";
import { negotiate } from "./formats.ts";
import { readListRequest, selectList } from "./list.ts";
import {
  encodePairs,
  FORMAT_CONTROL,
  type Pairs,
  readPositive,
  readQuery,
  windowOf,
} from "./query.ts";
import {
  encodeJson,
  encodeLines,
  serveDocument,
  serveTransient,
} from "./responses.ts";

export const unsupported = (intrinsic: string): Result<never, Fault> =>
  err({
    code: "capability-not-supported",
    detail: `This scope does not offer ${intrinsic}`,
  });

function readPin(
  { scope }: Exchange,
  raw: string | undefined,
): Result<Revision | undefined, Fault> {
  if (raw === undefined) return ok(undefined);
  if (scope.store.revisions === undefined)
    return invalid("An unversioned scope has no revision to pin");
  const revision = revisionSchema.safeParse(raw);
  return revision.success ?
      ok(revision.data)
    : invalid("revision must be a revision token");
}

function readSelector(
  raw: string | undefined,
): Result<Selector | undefined, Fault> {
  if (raw === undefined) return ok(undefined);
  const selector = parseJsonWith(raw, selectorSchema);
  return selector.ok ? selector : invalid(`select: ${selector.error}`);
}

// One resource, current or pinned, whole or selected.
export async function serveResource(
  exchange: Exchange,
  id: ResourceId,
): Promise<Answer> {
  const { scope, request, query, preference } = exchange;
  const { store, base } = scope;
  const { catalog } = store;
  const named = readQuery(query, ["revision", "select"]);
  if (!named.ok) return named;
  const revision = readPin(exchange, named.value.revision);
  if (!revision.ok) return revision;
  const selector = readSelector(named.value.select);
  if (!selector.ok) return selector;
  const format = negotiate(preference, {
    formats: ["json", "markdown"],
    byDefault: "markdown",
  });
  if (!format.ok) return format;
  const found = await store.get({
    id,
    ...(revision.value === undefined ? {} : { revision: revision.value }),
  });
  if (!found.ok) return found;
  const representation = await selectResource({
    catalog,
    resource: found.value,
    selector: selector.value,
    read: async (target, rev) => {
      const read = await store.get({
        id: resourceIdSchema.parse(target),
        ...(rev === undefined ? {} : { revision: revisionSchema.parse(rev) }),
      });
      return read.ok && (rev !== undefined || isLive(read.value)) ?
          read.value
        : undefined;
    },
  });
  return ok(
    serveDocument(request, {
      format: format.value,
      text:
        format.value === "json" ?
          encodeJson(representation)
        : presentResource({ catalog, base: base.href }, representation),
      headers: serviceLink(scope),
    }),
  );
}

// Every match at once.
export async function serveList(
  exchange: Exchange,
  format: TransferFormat,
): Promise<Answer> {
  const request = readListRequest(exchange);
  if (!request.ok) return request;
  const found = await selectList(exchange, request.value);
  if (!found.ok) return found;
  const { items } = found.value;
  return ok(
    serveDocument(exchange.request, {
      format,
      text: format === "json" ? encodeJson(items) : encodeLines(items),
    }),
  );
}

function readRevisionsRequest(
  query: Pairs,
): Result<
  Readonly<{ after: PageCursor | undefined; limit: number | undefined }>,
  Fault
> {
  const named = readQuery(query, ["after", "limit"]);
  if (!named.ok) return named;
  const limit = readPositive("limit", named.value.limit);
  if (!limit.ok) return limit;
  const after = readCursor(named.value.after);
  return after.ok ? ok({ after: after.value, limit: limit.value }) : after;
}

// A resource's history, oldest first, continued through a `next` link to the
// cut its first window read at.
export async function serveRevisions(
  exchange: Exchange,
  input: Readonly<{ id: ResourceId; format: TransferFormat }>,
): Promise<Answer> {
  const { scope, query } = exchange;
  const { id, format } = input;
  const { revisions } = scope.store;
  if (revisions === undefined) return unsupported("revisions");
  const request = readRevisionsRequest(query);
  if (!request.ok) return request;
  const { after, limit } = request.value;
  const page = await revisions({
    id,
    limit: windowOf(limit),
    ...(after === undefined ? {} : { after }),
  });
  if (!page.ok) return page;
  const { items, cursor } = page.value;
  return ok(
    serveTransient({
      format,
      text: format === "json" ? encodeJson(items) : encodeLines(items),
      headers:
        cursor === undefined ?
          {}
        : {
            link: nextLink(exchange, {
              address: `${localUrl(scope.base.href, id)}/-/revisions`,
              after: cursor,
            }),
          },
    }),
  );
}

export function readCursor(
  raw: string | undefined,
): Result<PageCursor | undefined, Fault> {
  if (raw === undefined) return ok(undefined);
  const cursor = pageCursorSchema.safeParse(raw);
  return cursor.success ? ok(cursor.data) : invalid("after must be a cursor");
}

const AFTER = "after";

// A continuation that repeats exactly the controls it was reached with.
export function nextLink(
  { query, preference: { named } }: Exchange,
  input: Readonly<{ address: string; after: PageCursor }>,
): string {
  const { address, after } = input;
  const controls = encodePairs([
    ...query.filter(([name]) => name !== AFTER),
    ...(named?.by === "url" ? [[FORMAT_CONTROL, named.format] as const] : []),
    [AFTER, after],
  ]);
  return `<${address}?${controls}>; rel="next"`;
}
