import { z } from "zod";

import type { Fault } from "../contracts.ts";
import { idempotencyKeySchema } from "../contracts/calls.ts";
import { assertNever, ok, type Result } from "../result.ts";
import type { Exchange } from "./exchange.ts";
import { listRequestSchema, readListRequest } from "./list.ts";
import { INDEXES } from "./overview.ts";
import { readQuery } from "./query.ts";
import type { Route } from "./route.ts";

// Where a paged read stands, and where a first page begins.

const offset = z.int().nonnegative();
export const positionSchema = z.discriminatedUnion("read", [
  z.strictObject({
    read: z.literal("list"),
    request: listRequestSchema,
    // The moment the first page was read at.
    at: z.string().optional(),
    offset,
  }),
  z.strictObject({
    read: z.literal("index"),
    index: z.enum(INDEXES),
    // The installation the first page described.
    catalog: z.string(),
    offset,
  }),
  // A Call that ran once, under the key its reply is saved by.
  z.strictObject({
    read: z.literal("call"),
    key: idempotencyKeySchema,
    fingerprint: z.string(),
    offset,
  }),
  // A result held in memory, for a scope that can read it back no other way.
  z.strictObject({ read: z.literal("snapshot"), id: z.string(), offset }),
]);
export type Position = z.infer<typeof positionSchema>;

export type PagedRoute = Extract<
  Route,
  Readonly<{ kind: "list" | "types" | "operations" }>
>;

export function beginning(
  exchange: Exchange,
  route: PagedRoute,
): Result<Position, Fault> {
  const { query, scope } = exchange;
  switch (route.kind) {
    case "types":
    case "operations": {
      const none = readQuery(query, []);
      return none.ok ?
          ok({
            read: "index",
            index: route.kind,
            catalog: scope.store.catalog.digest,
            offset: 0,
          })
        : none;
    }
    case "list": {
      const request = readListRequest(exchange);
      return request.ok ?
          ok({ read: "list", request: request.value, offset: 0 })
        : request;
    }
    default:
      return assertNever(route);
  }
}
