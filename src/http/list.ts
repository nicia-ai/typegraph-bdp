import { z } from "zod";

import {
  type Fault,
  type LiveResource,
  type Metadata,
  type ResourceId,
  resourceIdSchema,
} from "../contracts.ts";
import { invalid } from "../domain/fault.ts";
import { memberOf } from "../domain/json.ts";
import { ok, type Result } from "../result.ts";
import type { Exchange } from "./exchange.ts";
import {
  compilePredicates,
  predicatesSchema,
  splitPredicates,
} from "./predicates.ts";
import { readCount, readFlag, readQuery } from "./query.ts";

// The one selection behind every List, whatever its format or page size.

export const listRequestSchema = z
  .strictObject({
    predicates: predicatesSchema,
    includeSystem: z.boolean(),
    // Only the IDs past this one, which need not name anything.
    afterId: resourceIdSchema.optional(),
    // The first so many matches, or every one.
    limit: z.int().positive().optional(),
  })
  .readonly();
export type ListRequest = z.infer<typeof listRequestSchema>;

export function readListRequest({
  query,
  scope,
}: Exchange): Result<ListRequest, Fault> {
  const { predicates, controls } = splitPredicates(query);
  const named = readQuery(controls, [
    "includeSystem",
    "orderById",
    "afterId",
    "limit",
  ]);
  if (!named.ok) return named;
  const includeSystem = readFlag("includeSystem", named.value.includeSystem);
  if (!includeSystem.ok) return includeSystem;
  const afterId = readBoundary(named.value);
  if (!afterId.ok) return afterId;
  const limit = readCount("limit", named.value.limit);
  if (!limit.ok) return limit;
  const maximum = maximumOf(scope.store.capabilities);
  if (limit.value !== undefined && limit.value > maximum)
    return invalid(`limit is at most ${maximum}`);
  const compiled = compilePredicates(scope.store.catalog, predicates);
  if (!compiled.ok) return compiled;
  return ok({
    predicates,
    includeSystem: includeSystem.value,
    ...(afterId.value === undefined ? {} : { afterId: afterId.value }),
    ...(limit.value === undefined || limit.value === 0 ?
      {}
    : { limit: limit.value }),
  });
}

// The most matches one result holds, where the scope advertises a bound.
function maximumOf(capabilities: Metadata): number {
  const list = memberOf(memberOf(capabilities, "intrinsics"), "list");
  const maximum = memberOf(list, "maxResultSize");
  return typeof maximum === "number" ? maximum : Number.POSITIVE_INFINITY;
}

const ORDER_BY_ID = "true";

// Every List is in ID order, so asking for that order only permits a boundary.
function readBoundary({
  orderById,
  afterId,
}: Readonly<{
  orderById?: string;
  afterId?: string;
}>): Result<ResourceId | undefined, Fault> {
  if (orderById !== undefined && orderById !== ORDER_BY_ID)
    return invalid(`orderById must be ${ORDER_BY_ID}`);
  if (afterId === undefined) return ok(undefined);
  if (orderById === undefined)
    return invalid(`afterId needs orderById=${ORDER_BY_ID}`);
  const id = resourceIdSchema.safeParse(afterId);
  return id.success ? ok(id.data) : invalid("afterId must be a local ID");
}

// Every match in order, now or as the moment `at` names found them.
export async function selectList(
  { scope }: Exchange,
  request: ListRequest,
  at?: string,
): Promise<
  Result<Readonly<{ items: ReadonlyArray<LiveResource>; at?: string }>, Fault>
> {
  const { predicates, includeSystem, afterId, limit } = request;
  const test = compilePredicates(scope.store.catalog, predicates);
  if (!test.ok) return test;
  return scope.store.list({
    includeSystem,
    // Without a test, a store can stop reading at the limit.
    ...(predicates.length === 0 ? {} : { matching: test.value }),
    ...(at === undefined ? {} : { at }),
    ...(afterId === undefined ? {} : { after: afterId }),
    ...(limit === undefined ? {} : { limit }),
  });
}
