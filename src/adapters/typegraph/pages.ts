import { createHash } from "node:crypto";

import { asNodeId } from "@nicia-ai/typegraph";
import { z } from "zod";

import {
  DEFAULT_TYPE_MATCH,
  type Fault,
  type Filter,
  type PageLimit,
  type Resource,
  resourceIdSchema,
} from "../../contracts.ts";
import { pageOf } from "../../domain/page.ts";
import { canonicalFilter, matchesFilter } from "../../domain/resource-value.ts";
import {
  type GraphTransaction,
  type Inventory,
  inventoryProps,
  inventorySourceSchema,
  orderKey,
  typeKeys,
} from "../../graph.ts";
import { err, ok, type Result } from "../../result.ts";
import type {
  BdpStore,
  ChangePage,
  SnapshotPage,
  SnapshotRequest,
} from "../../store.ts";
import {
  type CursorOf,
  decodeCursor,
  encodeCursor,
  type Stream,
} from "./cursor.ts";
import { intrinsicAt } from "./intrinsics.ts";
import { changeEventOf, currentAt, resourceFrom } from "./revision.ts";
import { scopeState } from "./scope.ts";

type Snapshot<S extends "enumerate" | "revisions"> = Readonly<{
  snapshot: number;
  intrinsicSnapshot: number;
  limit: PageLimit;
  key: string;
  resume: CursorOf[S] | undefined;
}>;

// The first page captures the snapshot cut; a continuation reuses the one in its cursor.
async function readSnapshot<S extends "enumerate" | "revisions">(
  tx: GraphTransaction,
  request: SnapshotRequest & Readonly<{ stream: Stream<S> }>,
): Promise<Result<Snapshot<S>, Fault>> {
  const state = await scopeState(tx);
  const common = { key: state.key, limit: request.limit };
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

type Candidates = Readonly<{
  filter: Filter;
  after: string;
  limit: number;
}>;

// The next identities in order that the filter can match. An is-type filter
// reads the type index, so identities that never held a matching type cost
// nothing; every condition is still checked against the state at the cut.
function candidates(tx: GraphTransaction, input: Candidates) {
  const { filter, after, limit } = input;
  const typed = filter.find((condition) => condition.kind === "is-type");
  if (typed === undefined)
    return tx
      .query()
      .from("BdpInventory", "i")
      .whereNode("i", (i) => i.orderKey.gt(after))
      .orderBy("i", "orderKey", "asc")
      .limit(limit)
      .select(({ i }) => ({
        resourceId: i.resourceId,
        source: i.source,
        orderKey: i.orderKey,
        firstOrdinal: i.firstOrdinal,
      }))
      .execute();
  const keys = typeKeys({
    type: typed.type.type,
    match: typed.match ?? DEFAULT_TYPE_MATCH,
  });
  return tx
    .query()
    .from("BdpTyped", "t")
    .whereNode("t", (t) =>
      keys.match === "exact" ?
        t.typeKey.eq(keys.key)
      : t.typeKey.gte(keys.from).and(t.typeKey.lt(keys.to)),
    )
    .whereNode("t", (t) => t.orderKey.gt(after))
    .orderBy("t", "orderKey", "asc")
    .limit(limit)
    .select(({ t }) => ({
      resourceId: t.resourceId,
      source: t.source,
      orderKey: t.orderKey,
      firstOrdinal: t.firstOrdinal,
    }))
    .execute();
}

export async function enumeratePage(
  tx: GraphTransaction,
  input: Parameters<BdpStore["enumerate"]>[0],
): Promise<Result<SnapshotPage<Resource>, Fault>> {
  const filter = input.where ?? [];
  const stream = {
    stream: "enumerate",
    selection: createHash("sha256")
      .update(canonicalFilter(filter))
      .digest("base64url"),
  } as const;
  const resolved = await readSnapshot(tx, { ...input, stream });
  if (!resolved.ok) return resolved;
  const { snapshot, intrinsicSnapshot, limit, key, resume } = resolved.value;
  const batchSize = Math.min(limit + 1, 64);
  let after = resume?.afterId === undefined ? "" : orderKey(resume.afterId);
  const rows: Resource[] = [];
  while (rows.length <= limit) {
    const batch = await candidates(tx, { filter, after, limit: batchSize });
    for (const node of batch) {
      const {
        resourceId: id,
        source,
        orderKey: next,
        firstOrdinal,
      } = inventoryProps.parse(node);
      // An identity that held two matching types appears once per type, each
      // time with its own inventory entry.
      if (next === after) continue;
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
    if (batch.length < batchSize) break;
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
      origin: encodeCursor({ ...stream, snapshot, intrinsicSnapshot }, key),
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
): Promise<Result<SnapshotPage<Resource>, Fault>> {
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
      origin: encodeCursor(
        { ...stream, snapshot, intrinsicSnapshot, afterOrdinal: 0 },
        key,
      ),
    }),
  );
}

export async function pullPage(
  tx: GraphTransaction,
  input: Parameters<BdpStore["pull"]>[0],
): Promise<Result<ChangePage, Fault>> {
  const { start, limit } = input;
  if (
    start.kind === "ordinal" &&
    (!Number.isSafeInteger(start.from) || start.from < 0)
  ) {
    return err({
      code: "invalid-parameter",
      detail: "from must be a non-negative ordinal",
    });
  }
  const { key, ordinal } = await scopeState(tx);
  const stream = { stream: "changes", selection: "sys/changes" } as const;
  const decoded =
    start.kind === "ordinal" ?
      ok({ afterOrdinal: Math.max(0, start.from - 1) })
    : decodeCursor({ key, token: start.after, stream });
  if (!decoded.ok) return decoded;
  const position = decoded.value.afterOrdinal;
  const rows = await tx
    .query()
    .from("BdpRevision", "r")
    .whereNode("r", (r) => r.ordinal.gt(position))
    .orderBy("r", "ordinal", "asc")
    .limit(limit)
    .select(({ r }) => r)
    .execute();
  const items = rows.map(changeEventOf);
  const afterOrdinal = items.at(-1)?.ordinal ?? position;
  return ok({
    items,
    head: afterOrdinal >= ordinal,
    cursor: encodeCursor({ ...stream, afterOrdinal }, key),
  });
}
