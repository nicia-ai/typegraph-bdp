import { createHash } from "node:crypto";

import { z } from "zod";

import {
  type Metadata,
  type Resource,
  resourceIdSchema,
  type ResourceRef,
  resourceSchema,
} from "../../contracts.ts";
import { AppError } from "../../errors.ts";

// A record the scope read, at its position in its section's id order. A
// TypeGraph id is any string, so a record whose BDP id, or an endpoint's, is
// not a resource identifier has no resource: no GET could address it, so list
// skips it past its position and get answers not found.
export type ScannedRecord = Readonly<{
  position: string;
  resource: Resource | undefined;
}>;

// A kind's type path and the document that defines its type.
export type RecordType = Readonly<{
  path: string;
  authority: ResourceRef;
}>;

export type EdgeEndpoints = Readonly<{
  from: Readonly<{ path: string }>;
  to: Readonly<{ path: string }>;
}>;

const graphRow = z.looseObject({
  id: z.string().min(1),
  meta: z.looseObject({ createdAt: z.iso.datetime() }),
});
const edgeRow = graphRow.extend({
  fromId: z.string().min(1),
  toId: z.string().min(1),
});
const ROW_ENVELOPE = new Set([
  "id",
  "kind",
  "meta",
  "fromKind",
  "fromId",
  "toKind",
  "toId",
]);

export function projectResource(input: unknown): Resource {
  const resource = resourceSchema.safeParse(input);
  if (!resource.success)
    throw new AppError(
      "internal",
      "A graph record could not be projected as a BDP resource",
      { cause: resource.error },
    );
  return resource.data;
}

function bodyOf(row: Readonly<Record<string, unknown>>): object {
  return Object.fromEntries(
    Object.entries(row).filter(([name]) => !ROW_ENVELOPE.has(name)),
  );
}

function isAddressable(ids: ReadonlyArray<string>): boolean {
  return ids.every((id) => resourceIdSchema.safeParse(id).success);
}

export function intrinsicResource(
  input: Readonly<{
    id: string;
    type: string;
    body: object;
    metadata?: Metadata | undefined;
  }>,
): Resource {
  const { metadata, ...resource } = input;
  // Even an unversioned scope gives an intrinsic a validator revision.
  const rev = createHash("sha256")
    .update(JSON.stringify(input))
    .digest("base64url");
  return projectResource({
    ...resource,
    id: { id: input.id, rev },
    storageClass: "intrinsic",
    ...(metadata === undefined ? {} : { metadata }),
  });
}

export function nodeRecord(type: RecordType, row: unknown): ScannedRecord {
  const { id, meta, ...rest } = graphRow.parse(row);
  const resourceId = `${type.path}/${id}`;
  return {
    position: id,
    resource:
      isAddressable([resourceId]) ?
        projectResource({
          id: { id: resourceId },
          type: type.path,
          authority: type.authority,
          body: bodyOf(rest),
          createdAt: meta.createdAt,
        })
      : undefined,
  };
}

// A relationship is served only with both endpoints, so each ref it carries resolves.
export function edgeRecord(
  type: RecordType & EdgeEndpoints,
  row: unknown,
): ScannedRecord {
  const { id, meta, fromId, toId, ...rest } = edgeRow.parse(row);
  const resourceId = `${type.path}/${id}`;
  const source = `${type.from.path}/${fromId}`;
  const target = `${type.to.path}/${toId}`;
  return {
    position: id,
    resource:
      isAddressable([resourceId, source, target]) ?
        projectResource({
          id: { id: resourceId },
          type: type.path,
          authority: type.authority,
          body: {
            source: { id: source },
            target: { id: target },
            ...bodyOf(rest),
          },
          createdAt: meta.createdAt,
        })
      : undefined,
  };
}
