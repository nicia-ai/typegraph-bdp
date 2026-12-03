import { createHash } from "node:crypto";

import { asNodeId } from "@nicia-ai/typegraph";
import { z } from "zod";

import {
  type ChangeEvent,
  type Fault,
  type Resource,
  resourceIdSchema,
} from "../../contracts.ts";
import { pageLimit, pageOf } from "../../domain/page.ts";
import { canonicalFilter, matchesFilter } from "../../domain/resource-value.ts";
import {
  type GraphTransaction,
  type Inventory,
  inventoryProps,
  inventorySourceSchema,
  orderKey,
} from "../../graph.ts";
import { err, ok, type Result } from "../../result.ts";
import type { BdpStore, Page, PageRequest } from "../../store.ts";
import {
  type CursorOf,
  decodeCursor,
  encodeCursor,
  type Stream,
} from "./cursor.ts";
import { intrinsicAt } from "./intrinsics.ts";
import { eventFrom, parseRevisionRow, resourceFrom } from "./revision.ts";
import { currentAt, scopeState } from "./scope.ts";

type Snapshot<S extends "list" | "revisions"> = Readonly<{
  snapshot: number;
  intrinsicSnapshot: number;
  limit: number;
  key: string;
  resume: CursorOf[S] | undefined;
}>;

// The first page captures the snapshot cut; a continuation reuses the one in its cursor.
async function readSnapshot<S extends "list" | "revisions">(
  tx: GraphTransaction,
  request: PageRequest & Readonly<{ stream: Stream<S> }>,
): Promise<Result<Snapshot<S>, Fault>> {
  const count = pageLimit(request.limit);
  if (!count.ok) return count;
  const state = await scopeState(tx);
  const common = { key: state.key, limit: count.value };
  if (request.after === undefined) {
    return ok({
      ...common,
      snapshot: state.ordinal,
      intrinsicSnapshot: state.intrinsicOrdinal,
      resume: undefined,
    });
  }
  const decoded = decodeCursor({
    key: state.key,
    token: request.after,
    stream: request.stream,
  });
  if (!decoded.ok) return decoded;
  const cursor = decoded.value;
  return ok({
    ...common,
    snapshot: cursor.snapshot,
    intrinsicSnapshot: cursor.intrinsicSnapshot,
    resume: cursor,
  });
}

export async function listPage(
  tx: GraphTransaction,
  input: Parameters<BdpStore["list"]>[0],
): Promise<Result<Page<Resource>, Fault>> {
  const filter = input.where ?? [];
  const stream = {
    stream: "list",
    selection: createHash("sha256")
      .update(canonicalFilter(filter))
      .digest("base64url"),
  } as const;
  const resolved = await readSnapshot(tx, { ...input, stream });
  if (!resolved.ok) return resolved;
  const { snapshot, intrinsicSnapshot, limit, key, resume } = resolved.value;
  const batchSize = Math.min(limit + 1, 64);
  let after = resume === undefined ? "" : orderKey(resume.afterId);
  const rows: Resource[] = [];
  while (rows.length <= limit) {
    const candidates = await tx
      .query()
      .from("BdpInventory", "i")
      .whereNode("i", (i) => i.orderKey.gt(after))
      .orderBy("i", "orderKey", "asc")
      .limit(batchSize)
      .select(({ i }) => ({
        resourceId: i.resourceId,
        source: i.source,
        orderKey: i.orderKey,
        firstOrdinal: i.firstOrdinal,
      }))
      .execute();
    for (const node of candidates) {
      const {
        resourceId: id,
        source,
        orderKey: next,
        firstOrdinal,
      } = inventoryProps.parse(node);
      after = next;
      const cut = source === "intrinsic" ? intrinsicSnapshot : snapshot;
      if (firstOrdinal > cut) continue;
      const current = await (source === "intrinsic" ?
        intrinsicAt(tx, { id, cut })
      : currentAt(tx, { id, cut }));
      if (
        current === undefined ||
        current.retired === true ||
        !matchesFilter(current, filter)
      )
        continue;
      rows.push(current);
      if (rows.length > limit) break;
    }
    if (candidates.length < batchSize) break;
  }
  return ok(
    pageOf({
      rows,
      limit,
      item: (row) => row,
      encode: (last) =>
        encodeCursor(
          {
            ...stream,
            snapshot,
            intrinsicSnapshot,
            afterId: resourceIdSchema.parse(last.id.id),
          },
          key,
        ),
    }),
  );
}

const historyRows = z
  .array(
    z
      .strictObject({
        resourceId: resourceIdSchema,
        representation: z.string(),
        ordinal: z.int().positive(),
      })
      .readonly(),
  )
  .readonly();

export async function revisionsPage(
  tx: GraphTransaction,
  input: Parameters<BdpStore["revisions"]>[0],
): Promise<Result<Page<Resource>, Fault>> {
  const { id } = input;
  const stream = { stream: "revisions", selection: id } as const;
  const resolved = await readSnapshot(tx, { ...input, stream });
  if (!resolved.ok) return resolved;
  const { snapshot, intrinsicSnapshot, limit, key, resume } = resolved.value;
  const identity = await tx.nodes.BdpInventory.getById(
    asNodeId<typeof Inventory>(id),
  );
  if (identity === undefined) return err({ code: "resource-not-found" });
  const source = inventorySourceSchema.parse(identity.source);
  const kind = source === "intrinsic" ? "BdpIntrinsicRevision" : "BdpRevision";
  const cut = source === "intrinsic" ? intrinsicSnapshot : snapshot;
  const first = resume?.afterOrdinal ?? 0;
  const rows = historyRows.parse(
    await tx
      .query()
      .from(kind, "r")
      .whereNode("r", (r) => r.resourceId.eq(id))
      .whereNode("r", (r) => r.ordinal.gt(first))
      .whereNode("r", (r) => r.ordinal.lte(cut))
      .orderBy("r", "ordinal", "asc")
      .limit(limit + 1)
      .select(({ r }) => ({
        resourceId: r.resourceId,
        representation: r.representation,
        ordinal: r.ordinal,
      }))
      .execute(),
  );
  if (rows.length === 0 && input.after === undefined)
    return err({ code: "resource-not-found" });
  return ok(
    pageOf({
      rows,
      limit,
      item: resourceFrom,
      encode: (last) =>
        encodeCursor(
          {
            ...stream,
            snapshot,
            intrinsicSnapshot,
            afterOrdinal: last.ordinal,
          },
          key,
        ),
    }),
  );
}

export async function pullPage(
  tx: GraphTransaction,
  input: Parameters<BdpStore["pull"]>[0],
): Promise<Result<Page<ChangeEvent>, Fault>> {
  const { after, from, limit } = input;
  const count = pageLimit(limit);
  if (!count.ok) return count;
  if (
    from !== undefined &&
    (after !== undefined || !Number.isSafeInteger(from) || from < 0)
  ) {
    return err({
      code: "invalid-parameter",
      detail: "from must be a non-negative ordinal and cannot accompany after",
    });
  }
  const { key, ordinal } = await scopeState(tx);
  const stream = { stream: "changes", selection: "sys/changes" } as const;
  const decoded =
    after === undefined ?
      ok({ afterOrdinal: Math.max(0, (from ?? 1) - 1) })
    : decodeCursor({ key, token: after, stream });
  if (!decoded.ok) return decoded;
  const position = decoded.value.afterOrdinal;
  const rows = await tx
    .query()
    .from("BdpRevision", "r")
    .whereNode("r", (r) => r.ordinal.gt(position))
    .orderBy("r", "ordinal", "asc")
    .limit(count.value)
    .select(({ r }) => r)
    .execute();
  const items = rows.map(parseRevisionRow).map(eventFrom);
  const afterOrdinal = items.at(-1)?.ordinal ?? position;
  return ok({
    items,
    head: afterOrdinal >= ordinal,
    cursor: encodeCursor({ ...stream, afterOrdinal }, key),
  });
}
