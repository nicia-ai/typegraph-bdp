import { z } from "zod";

import {
  type ChangeEvent,
  changeEventSchema,
  HTTP_STATUS,
  type Resource,
  type ResourceRef,
  resourceRefSchema,
  resourceSchema,
} from "../contracts.ts";
import {
  type ProjectedResource,
  projectResource,
  type ResourceProjection,
} from "../domain/selector.ts";
import type { Mutation, Page } from "../store.ts";

function pageSchema<S extends z.ZodType>(
  item: S,
): z.ZodType<
  Readonly<{
    items: ReadonlyArray<z.output<S>>;
    cursor?: string | undefined;
    head?: boolean | undefined;
  }>
> {
  return z
    .strictObject({
      items: z.array(item).readonly(),
      cursor: z.string().min(1).optional(),
      head: z.boolean().optional(),
    })
    .readonly();
}

const resourcePageSchema = pageSchema(resourceSchema);
const changePageSchema = pageSchema(changeEventSchema);

function project(
  resource: Resource,
  projection: ResourceProjection | undefined,
): Resource | ProjectedResource {
  return projection === undefined ? resource : (
      projectResource(resource, projection)
    );
}

export function serveResourcePage(
  page: Page<Resource>,
  projection?: ResourceProjection,
): Response {
  const valid = resourcePageSchema.parse(page);
  return Response.json({
    ...valid,
    items: valid.items.map((item) => project(item, projection)),
  });
}

export function serveChangePage(page: Page<ChangeEvent>): Response {
  return Response.json(changePageSchema.parse(page));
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
  const condition = request.headers.get("If-None-Match");
  // An opaque tag can contain commas. Compare whole tags using weak comparison for GET.
  const candidates = condition?.match(/(?:W\/)?"[^"]*"/gu);
  if (
    condition === "*" ||
    (tag !== undefined &&
      candidates?.some(
        (candidate) => candidate === tag || candidate === `W/${tag}`,
      ) === true)
  )
    return new Response(null, { status: HTTP_STATUS.NOT_MODIFIED, headers });
  return Response.json(project(resource, projection), { headers });
}

export function serveMutation<T>(input: {
  schema: z.ZodType<T>;
  result: Mutation<T>;
  etag?: string | undefined;
  location?: string | undefined;
}): Response {
  const { schema, result, etag, location } = input;
  const headers = new Headers();
  if (etag !== undefined) headers.set("etag", `"${etag}"`);
  if (result.transaction !== undefined)
    headers.set("BDP-Transaction", result.transaction);
  if (location !== undefined) headers.set("location", location);
  return Response.json(schema.parse(result.value), {
    status: location === undefined ? HTTP_STATUS.OK : HTTP_STATUS.CREATED,
    headers,
  });
}

export function serveRef(result: Mutation<ResourceRef>): Response {
  return serveMutation({
    schema: resourceRefSchema,
    result,
    etag: result.value.rev,
  });
}
