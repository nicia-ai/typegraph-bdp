import { z } from "zod";

import {
  isLive,
  type LiveResource,
  resourceIdSchema,
  resourceSchema,
} from "../../contracts.ts";
import { AppError } from "../../errors.ts";

// A record the scope read, at its position in its group's key order. A
// TypeGraph key is any string, so a record whose BDP ID, or an endpoint's, is
// not a resource identifier has no resource: no GET could address it, so a
// list skips past it and a read answers not found.
export type ScannedRecord = Readonly<{
  key: string;
  resource: LiveResource | undefined;
}>;

const graphRow = z.looseObject({
  id: z.string().min(1),
  meta: z.looseObject({ createdAt: z.iso.datetime() }),
});
const edgeRow = graphRow.extend({
  fromKind: z.string().min(1),
  fromId: z.string().min(1),
  toKind: z.string().min(1),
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

export type RecordType = Readonly<{ kind: string; authority: string }>;

export const idOf = (kind: string, key: string): string => `${kind}/${key}`;

// A node or edge by its kind and key.
export type Place = Readonly<{ kind: string; key: string }>;

export function placeOf(id: string): Place | undefined {
  const slash = id.indexOf("/");
  return slash < 1 || slash === id.length - 1 ?
      undefined
    : { kind: id.slice(0, slash), key: id.slice(slash + 1) };
}

function project(
  { kind, authority }: RecordType,
  input: Readonly<{
    row: z.output<typeof graphRow>;
    endpoints: Readonly<Record<string, Readonly<{ id: string }>>>;
  }>,
): ScannedRecord {
  const { row, endpoints } = input;
  const id = idOf(kind, row.id);
  const named = [id, ...Object.values(endpoints).map((end) => end.id)];
  if (!named.every((name) => resourceIdSchema.safeParse(name).success))
    return { key: row.id, resource: undefined };
  const resource = resourceSchema.safeParse({
    id: { id },
    type: kind,
    authority,
    body: {
      ...endpoints,
      ...Object.fromEntries(
        Object.entries(row).filter(
          ([name, value]) => !ROW_ENVELOPE.has(name) && value !== undefined,
        ),
      ),
    },
    createdAt: row.meta.createdAt,
    storageClass: "durable",
  });
  if (!resource.success || !isLive(resource.data))
    throw new AppError(
      "internal",
      "A graph record could not be projected as a BDP resource",
      { cause: resource.error },
    );
  return { key: row.id, resource: resource.data };
}

export const nodeRecord = (type: RecordType, row: unknown): ScannedRecord =>
  project(type, { row: graphRow.parse(row), endpoints: {} });

export type ScannedEdge = ScannedRecord &
  Readonly<{ ends: Readonly<{ from: Place; to: Place }> }>;

// An edge is served only with both endpoints, so each reference resolves.
export function edgeRecord(type: RecordType, source: unknown): ScannedEdge {
  const row = edgeRow.parse(source);
  const from = { kind: row.fromKind, key: row.fromId };
  const to = { kind: row.toKind, key: row.toId };
  return {
    ...project(type, {
      row,
      endpoints: {
        source: { id: idOf(from.kind, from.key) },
        target: { id: idOf(to.kind, to.key) },
      },
    }),
    ends: { from, to },
  };
}
