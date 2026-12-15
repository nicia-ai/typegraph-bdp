import { z } from "zod";

import {
  type ChangeEvent,
  changeEventSchema,
  deleteResultSchema,
  HTTP_STATUS,
  type Resource,
  resourceRefSchema,
  resourceSchema,
} from "../contracts.ts";
import {
  type ProjectedResource,
  projectResource,
  type ResourceProjection,
} from "../domain/selector.ts";
import type { DeleteOutcome, WriteOutcome } from "../store.ts";

// One page of an enumeration or a history, and the cursor that continues the
// same read when more remain.
export type ResourceWindow = Readonly<{
  items: ReadonlyArray<Resource>;
  cursor?: string;
}>;

const resourcePageSchema = z
  .strictObject({
    items: z.array(resourceSchema).readonly(),
    cursor: z.string().min(1).optional(),
  })
  .readonly();

function project(
  resource: Resource,
  projection: ResourceProjection | undefined,
): Resource | ProjectedResource {
  return projection === undefined ? resource : (
      projectResource(resource, projection)
    );
}

// Each request reads its own cut, so no cache may keep a page.
export function serveResourcePage(
  page: ResourceWindow,
  projection?: ResourceProjection,
): Response {
  const valid = resourcePageSchema.parse(page);
  return Response.json(
    { ...valid, items: valid.items.map((item) => project(item, projection)) },
    { headers: { "cache-control": "no-store" } },
  );
}

// One JSON Lines record of the change log.
export const changeLine = (event: ChangeEvent): string =>
  `${JSON.stringify(changeEventSchema.parse(event))}\n`;

// Whether `If-None-Match` names the representation `tag` validates, or any
// representation at all.
function unmodified(request: Request, tag: string | undefined): boolean {
  const condition = request.headers.get("If-None-Match");
  if (condition === "*") return true;
  // An opaque tag can contain commas. Compare whole tags using weak comparison for GET.
  const candidates = condition?.match(/(?:W\/)?"[^"]*"/gu);
  return (
    tag !== undefined &&
    candidates?.some(
      (candidate) => candidate === tag || candidate === `W/${tag}`,
    ) === true
  );
}

export function serveResource(
  value: Resource,
  request: Request,
  projection?: ResourceProjection,
): Response {
  const resource = resourceSchema.parse(value);
  const headers = new Headers();
  const tag =
    resource.id.rev === undefined ? undefined : `"${resource.id.rev}"`;
  if (tag !== undefined) headers.set("etag", tag);
  if (unmodified(request, tag))
    return new Response(null, { status: HTTP_STATUS.NOT_MODIFIED, headers });
  return Response.json(project(resource, projection), { headers });
}

// A write's reply names the revision it left current, and the transaction only
// when it committed one.
function outcomeHeaders(outcome: WriteOutcome): Headers {
  const headers = new Headers({ etag: `"${outcome.ref.rev}"` });
  if (outcome.kind === "committed")
    headers.set("BDP-Transaction", outcome.transaction);
  return headers;
}

export function serveWrite(outcome: WriteOutcome): Response {
  return Response.json(resourceRefSchema.parse(outcome.ref), {
    headers: outcomeHeaders(outcome),
  });
}

export function serveCreated(
  outcome: WriteOutcome,
  location: string,
): Response {
  const headers = outcomeHeaders(outcome);
  headers.set("location", location);
  return Response.json(resourceRefSchema.parse(outcome.ref), {
    status: HTTP_STATUS.CREATED,
    headers,
  });
}

// This scope never cascades a delete.
export function serveDelete(outcome: DeleteOutcome): Response {
  if (outcome.kind === "dry-run")
    return Response.json(
      deleteResultSchema.parse({ cascaded: [], dryRun: true }),
    );
  return Response.json(
    deleteResultSchema.parse({
      rev: outcome.ref.rev,
      cascaded: [],
      dryRun: false,
    }),
    { headers: outcomeHeaders(outcome) },
  );
}
