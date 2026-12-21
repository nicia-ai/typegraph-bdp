import { z } from "zod";

import {
  type Fault,
  pageCursorSchema,
  type ResourceId,
  resourceIdSchema,
} from "../contracts.ts";
import { idempotencyKeySchema } from "../contracts/calls.ts";
import { assertNever, ok, type Result } from "../result.ts";
import { INDEXES } from "./discovery.ts";
import type { Exchange } from "./exchange.ts";
import { predicatesSchema, splitPredicates } from "./predicates.ts";
import { readFlag, readLimit, readPosition, readQuery } from "./query.ts";
import { readCursor, unsupported } from "./reads.ts";
import type { Route } from "./route.ts";

// Where a paged read stands, and where each route's first page begins.

export const PAGE_SIZE = "pageSize";

// How many more items the reader asked for in all, if it said.
const remaining = z.int().positive().optional();
export const positionSchema = z.discriminatedUnion("read", [
  z.strictObject({
    read: z.literal("list"),
    predicates: predicatesSchema,
    after: z.string().optional(),
    remaining,
  }),
  z.strictObject({
    read: z.literal("index"),
    index: z.enum(INDEXES),
    after: z.string().optional(),
  }),
  z.strictObject({
    read: z.literal("revisions"),
    id: resourceIdSchema,
    after: pageCursorSchema.optional(),
    remaining,
  }),
  z.strictObject({
    read: z.literal("changes"),
    after: z.int().nonnegative(),
    through: z.int().nonnegative().optional(),
    remaining,
  }),
  z.strictObject({
    read: z.literal("export"),
    history: z.boolean(),
    after: pageCursorSchema.optional(),
  }),
  // Every record of an export is out, and only its closing one is left.
  z.strictObject({
    read: z.literal("export-end"),
    count: z.int().nonnegative(),
  }),
  z.strictObject({
    read: z.literal("call"),
    key: idempotencyKeySchema,
    fingerprint: z.string(),
    offset: z.int().nonnegative(),
  }),
]);
export type Position = z.infer<typeof positionSchema>;

export type PagedRoute =
  | Readonly<{ kind: "list" | "types" | "operations" | "changes" | "export" }>
  | Readonly<{ kind: "revisions"; id: ResourceId }>;

// Where a read begins when `pageSize` asks for it in pages.
export function beginning(
  { url, scope }: Exchange,
  route: PagedRoute,
): Result<
  Readonly<{ position: Position; pageSize: string | undefined }>,
  Fault
> {
  const { store } = scope;
  switch (route.kind) {
    case "types":
    case "operations": {
      const query = readQuery(url, [PAGE_SIZE]);
      return query.ok ?
          ok({
            pageSize: query.value.pageSize,
            position: { read: "index", index: route.kind },
          })
        : query;
    }
    case "list": {
      if (store.list === undefined) return unsupported("list");
      const { predicates, controls } = splitPredicates(url);
      const query = readQuery(controls, ["after", "limit", PAGE_SIZE]);
      if (!query.ok) return query;
      const { after, pageSize } = query.value;
      const limit = readLimit(query.value.limit);
      if (!limit.ok) return limit;
      return ok({
        pageSize,
        position: {
          read: "list",
          predicates,
          after,
          remaining: limit.value,
        },
      });
    }
    case "revisions": {
      if (store.revisions === undefined) return unsupported("revisions");
      const query = readQuery(url, ["after", "limit", PAGE_SIZE]);
      if (!query.ok) return query;
      const limit = readLimit(query.value.limit);
      if (!limit.ok) return limit;
      const after = readCursor(query.value.after);
      if (!after.ok) return after;
      return ok({
        pageSize: query.value.pageSize,
        position: {
          read: "revisions",
          id: route.id,
          after: after.value,
          remaining: limit.value,
        },
      });
    }
    case "changes": {
      if (store.changes === undefined) return unsupported("changes");
      const query = readQuery(url, ["after", "limit", PAGE_SIZE]);
      if (!query.ok) return query;
      const limit = readLimit(query.value.limit);
      if (!limit.ok) return limit;
      const after = readPosition("after", query.value.after);
      if (!after.ok) return after;
      return ok({
        pageSize: query.value.pageSize,
        position: {
          read: "changes",
          after: after.value ?? 0,
          remaining: limit.value,
        },
      });
    }
    case "export": {
      if (store.export === undefined) return unsupported("export");
      // Segments and pages are two ways to divide one file, so a page read
      // takes none of a segment's controls.
      const query = readQuery(url, ["history", PAGE_SIZE]);
      if (!query.ok) return query;
      const history = readFlag("history", query.value.history);
      if (!history.ok) return history;
      return ok({
        pageSize: query.value.pageSize,
        position: { read: "export", history: history.value },
      });
    }
    default:
      return assertNever(route);
  }
}

// Whether a request asks for a paged transfer of a read that offers one.
export const asksForPages = (
  { url }: Exchange,
  route: Route,
): route is PagedRoute =>
  url.searchParams.has(PAGE_SIZE) &&
  (route.kind === "list" ||
    route.kind === "types" ||
    route.kind === "operations" ||
    route.kind === "revisions" ||
    route.kind === "changes" ||
    route.kind === "export");
