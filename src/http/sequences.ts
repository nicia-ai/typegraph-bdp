import type { PageCursor, Resource, ResourceId } from "../contracts.ts";
import { defaultPageLimit, pageLimitSchema } from "../contracts.ts";
import { anchorFilter } from "../domain/authority.ts";
import { isIntrinsicId } from "../domain/intrinsic-lifecycle.ts";
import type { ResourceProjection } from "../domain/selector.ts";
import { AppError } from "../errors.ts";
import { err, ok } from "../result.ts";
import type { BdpStore, ChangeBatch, SnapshotPage } from "../store.ts";
import {
  carriedProjection,
  type Continuation,
  continuationCursor,
  continuationProjection,
  type ReadTarget,
  resumeRead,
} from "./continuation.ts";
import type { Exchange } from "./handler.ts";
import {
  type Input,
  intrinsicHistory,
  type PageControls,
  readChangeControls,
  readFilter,
  readPageControls,
  readSelector,
} from "./input.ts";
import { JSONL_MEDIA_TYPE, negotiate } from "./negotiation.ts";
import { changeLine, serveResourcePage } from "./representation.ts";
import { invalid, missing, problem, unsupported } from "./responses.ts";

// The primitives that return a sequence. `enumerate` and `revisions` answer a
// page and continue at their own URL; `changes` streams the change log.

export async function handleEnumerate(exchange: Exchange): Promise<Response> {
  const { scope, url } = exchange;
  const { enumerate } = scope.service;
  if (enumerate === undefined) return unsupported("enumerate is unsupported");
  const controls = readPageControls({
    url,
    operation: "enumerate",
    maxLimit: scope.maxListLimit,
  });
  if (!controls.ok) return controls.error;
  const requested = readFilter(url.searchParams.get("where"));
  if (!requested.ok) return requested.error;
  const sent =
    requested.value === undefined ?
      undefined
    : anchorFilter(requested.value, scope.base.href);
  const read = readSelection({
    url,
    controls: controls.value,
    target:
      sent === undefined ?
        { read: "enumerate" }
      : { read: "enumerate", where: sent },
  });
  if (!read.ok) return read.error;
  const { continuation, projection } = read.value;
  const where = continuation?.read === "enumerate" ? continuation.where : sent;
  const result = await enumerate({
    limit: controls.value.limit,
    ...(continuation === undefined ? {} : { after: continuation.position }),
    ...(where === undefined ? {} : { where }),
  });
  if (!result.ok) return problem(result.error);
  return servePage({
    page: result.value,
    projection,
    continue: (position) => ({
      read: "enumerate",
      ...(where === undefined ? {} : { where }),
      ...carriedProjection(projection),
      position,
    }),
  });
}

export async function handleRevisions(
  exchange: Exchange,
  id: ResourceId,
): Promise<Response> {
  const { scope, url } = exchange;
  const { revisions } = scope.service;
  if (revisions === undefined) return unsupported("revisions is unsupported");
  const controls = readPageControls({
    url,
    operation: "revisions",
    maxLimit: defaultPageLimit,
  });
  if (!controls.ok) return controls.error;
  const holder = scope.intrinsics.holderOf(id);
  if (holder.kind === "none") return missing();
  if (holder.kind === "handler" || isIntrinsicId(id)) return intrinsicHistory();
  const read = readSelection({
    url,
    controls: controls.value,
    target: { read: "revisions", id },
  });
  if (!read.ok) return read.error;
  const { continuation, projection } = read.value;
  const result = await revisions({
    id,
    limit: controls.value.limit,
    ...(continuation === undefined ? {} : { after: continuation.position }),
  });
  if (!result.ok) return problem(result.error);
  return servePage({
    page: result.value,
    projection,
    continue: (position) => ({
      read: "revisions",
      id,
      ...carriedProjection(projection),
      position,
    }),
  });
}

// A first page reads the selection the request sends. A later one continues
// the read its cursor names, with the selection that read carried.
function readSelection(
  input: Readonly<{ url: URL; controls: PageControls; target: ReadTarget }>,
): Input<
  Readonly<{
    continuation?: Continuation;
    projection: ResourceProjection | undefined;
  }>
> {
  const { url, controls, target } = input;
  const projection = readSelector(url);
  if (!projection.ok) return projection;
  if (controls.after === undefined) return ok({ projection: projection.value });
  const continuation = resumeRead({
    token: controls.after,
    target,
    projection: projection.value,
  });
  return continuation.ok ?
      ok({
        continuation: continuation.value,
        projection: continuationProjection(continuation.value),
      })
    : err(invalid(continuation.error));
}

function servePage(
  input: Readonly<{
    page: SnapshotPage<Resource>;
    projection: ResourceProjection | undefined;
    continue: (position: PageCursor) => Continuation;
  }>,
): Response {
  const { page, projection } = input;
  return serveResourcePage(
    page.cursor === undefined ?
      { items: page.items }
    : {
        items: page.items,
        cursor: continuationCursor(input.continue(page.cursor)),
      },
    projection,
  );
}

// `GET /-/changes` as JSON Lines: every event after the requested ordinal
// through the head the first batch observed, or the first `limit` of them. A
// refusal is answered before anything is delivered; a fault after that aborts
// the body, so a reader never mistakes a prefix for the whole.
export async function handleChanges(exchange: Exchange): Promise<Response> {
  const { scope, request, url, cause } = exchange;
  const { changes } = scope.service;
  if (changes === undefined) return unsupported("changes is unsupported");
  const media = negotiate(request, [JSONL_MEDIA_TYPE]);
  if (!media.ok) return media.error;
  const controls = readChangeControls(url);
  if (!controls.ok) return controls.error;
  const { after, limit = Number.POSITIVE_INFINITY } = controls.value;
  const first = await changes({ after, limit: windowOf(limit) });
  if (!first.ok) return problem(first.error);
  const lines = changeLines({ changes, first: first.value, after, limit });
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await lines.next();
        if (next.done === true) controller.close();
        else controller.enqueue(encoder.encode(next.value));
      } catch (error) {
        scope.reportFault({ error, cause });
        controller.error(error);
      }
    },
    async cancel() {
      await lines.return(undefined);
    },
  });
  return new Response(body, {
    headers: {
      "content-type": JSONL_MEDIA_TYPE,
      "cache-control": "no-store",
    },
  });
}

const windowOf = (remaining: number) =>
  pageLimitSchema.parse(Math.min(remaining, defaultPageLimit));

// Each yield is one batch of lines. A batch shorter than its window has read
// everything through the head.
async function* changeLines(
  input: Readonly<{
    changes: BdpStore["changes"];
    first: ChangeBatch;
    after: number;
    limit: number;
  }>,
): AsyncGenerator<string, undefined> {
  const { changes, first } = input;
  let batch = first;
  let window = windowOf(input.limit);
  let position = input.after;
  let remaining = input.limit;
  for (;;) {
    if (batch.items.length > 0) yield batch.items.map(changeLine).join("");
    position = batch.items.at(-1)?.ordinal ?? position;
    remaining -= batch.items.length;
    if (remaining <= 0 || batch.items.length < window || position >= batch.head)
      return;
    window = windowOf(remaining);
    const next = await changes({
      after: position,
      limit: window,
      through: batch.head,
    });
    if (!next.ok)
      throw new AppError("internal", "The change log failed mid-read", {
        cause: next.error,
      });
    batch = next.value;
  }
}
