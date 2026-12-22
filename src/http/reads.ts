import {
  type Fault,
  type PageCursor,
  pageCursorSchema,
  type ResourceId,
  type Revision,
  revisionSchema,
  selectorSchema,
} from "../contracts.ts";
import { toJsonObject } from "../domain/json.ts";
import { presentResource } from "../domain/presentation.ts";
import { localUrl } from "../domain/resource-url.ts";
import {
  projectResource,
  type ResourceProjection,
} from "../domain/selector.ts";
import { parseJsonWith } from "../parsing.ts";
import { err, ok, type Result } from "../result.ts";
import { serviceLink } from "./discovery.ts";
import type { Answer, Exchange } from "./exchange.ts";
import { negotiate } from "./formats.ts";
import { compilePredicates, scan, splitPredicates } from "./predicates.ts";
import { invalid, readLimit, readQuery, windowOf } from "./query.ts";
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
  if (scope.store.revisionModel === "unversioned")
    return invalid("An unversioned scope has no revision to pin");
  const revision = revisionSchema.safeParse(raw);
  return revision.success ?
      ok(revision.data)
    : invalid("revision must be a revision token");
}

// No type here declares a named expansion, so every expansion is unknown.
function readProjection(
  raw: string | undefined,
): Result<ResourceProjection, Fault> {
  if (raw === undefined) return ok({});
  const selector = parseJsonWith(raw, selectorSchema);
  if (!selector.ok) return invalid(`select: ${selector.error}`);
  const { expand = [], ...projection } = selector.value;
  return expand[0] === undefined ?
      ok(projection)
    : invalid(`select: unknown expansion ${expand[0]}`);
}

// One resource, current or pinned: its envelope as JSON or its body as
// Markdown.
export async function serveResource(
  exchange: Exchange,
  id: ResourceId,
): Promise<Answer> {
  const { scope, request, url } = exchange;
  const query = readQuery(url, ["revision", "select"]);
  if (!query.ok) return query;
  const revision = readPin(exchange, query.value.revision);
  if (!revision.ok) return revision;
  const projection = readProjection(query.value.select);
  if (!projection.ok) return projection;
  const format = negotiate(request, ["json", "markdown"], "markdown");
  if (!format.ok) return format;
  const found = await scope.store.get({
    id,
    ...(revision.value === undefined ? {} : { revision: revision.value }),
  });
  if (!found.ok) return found;
  const representation =
    query.value.select === undefined ?
      toJsonObject(found.value)
    : projectResource(found.value, projection.value);
  const text =
    format.value === "json" ?
      encodeJson(representation)
    : presentResource(
        { catalog: scope.store.catalog, base: scope.base.href },
        representation,
      );
  if (text === undefined)
    return err({ code: "not-acceptable", detail: "Read this value as JSON" });
  return ok(
    serveDocument(request, {
      format: format.value,
      text,
      headers: serviceLink(scope),
    }),
  );
}

// Whole current resources after an ID, each window read live and narrowed by
// any predicates.
export async function serveList(exchange: Exchange): Promise<Answer> {
  const { scope, request, url } = exchange;
  const { list } = scope.store;
  if (list === undefined) return unsupported("list");
  const { predicates, controls } = splitPredicates(url);
  const query = readQuery(controls, ["after", "limit"]);
  if (!query.ok) return query;
  const limit = readLimit(query.value.limit);
  if (!limit.ok) return limit;
  const test = compilePredicates(scope.store.catalog, predicates);
  if (!test.ok) return test;
  const format = negotiate(request, ["json", "jsonl"]);
  if (!format.ok) return format;
  const { after } = query.value;
  const { items } = await scan({
    list,
    test: test.value,
    after,
    want: windowOf(limit.value),
  });
  return ok(
    serveDocument(request, {
      format: format.value,
      text: format.value === "json" ? encodeJson(items) : encodeLines(items),
    }),
  );
}

// A resource's history, oldest first, continued through a `next` link to the
// cut its first window read at.
export async function serveRevisions(
  exchange: Exchange,
  id: ResourceId,
): Promise<Answer> {
  const { scope, request, url } = exchange;
  const { revisions } = scope.store;
  if (revisions === undefined) return unsupported("revisions");
  const query = readQuery(url, ["after", "limit"]);
  if (!query.ok) return query;
  const limit = readLimit(query.value.limit);
  if (!limit.ok) return limit;
  const after = readCursor(query.value.after);
  if (!after.ok) return after;
  const format = negotiate(request, ["json", "jsonl"]);
  if (!format.ok) return format;
  const page = await revisions({
    id,
    limit: windowOf(limit.value),
    ...(after.value === undefined ? {} : { after: after.value }),
  });
  if (!page.ok) return page;
  const { items, cursor } = page.value;
  return ok(
    serveTransient({
      format: format.value,
      text: format.value === "json" ? encodeJson(items) : encodeLines(items),
      headers:
        cursor === undefined ?
          {}
        : {
            link: nextLink(`${localUrl(scope.base.href, id)}/-/revisions`, {
              after: cursor,
              limit: query.value.limit,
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

// A continuation that repeats the controls it was reached with.
export function nextLink(
  address: string,
  controls: Readonly<Record<string, string | undefined>>,
): string {
  const target = new URL(address);
  for (const [name, value] of Object.entries(controls))
    if (value !== undefined) target.searchParams.set(name, value);
  return `<${target.href}>; rel="next"`;
}
