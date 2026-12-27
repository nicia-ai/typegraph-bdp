import { z } from "zod";

import type { Fault, LiveResource } from "../contracts.ts";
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
  const named = readQuery(controls, ["includeSystem", "limit"]);
  if (!named.ok) return named;
  const includeSystem = readFlag("includeSystem", named.value.includeSystem);
  if (!includeSystem.ok) return includeSystem;
  const limit = readCount("limit", named.value.limit);
  if (!limit.ok) return limit;
  const compiled = compilePredicates(scope.store.catalog, predicates);
  if (!compiled.ok) return compiled;
  return ok({
    predicates,
    includeSystem: includeSystem.value,
    ...(limit.value === undefined || limit.value === 0 ?
      {}
    : { limit: limit.value }),
  });
}

// Every match in order, now or as the moment `at` names found them.
export async function selectList(
  { scope }: Exchange,
  request: ListRequest,
  at?: string,
): Promise<
  Result<Readonly<{ items: ReadonlyArray<LiveResource>; at?: string }>, Fault>
> {
  const { predicates, includeSystem, limit } = request;
  const test = compilePredicates(scope.store.catalog, predicates);
  if (!test.ok) return test;
  const listed = await scope.store.list({
    includeSystem,
    ...(at === undefined ? {} : { at }),
    // A store cannot stop early at resources a predicate may yet drop.
    ...(limit === undefined || predicates.length > 0 ? {} : { limit }),
  });
  return listed.ok ?
      ok({
        ...listed.value,
        items: listed.value.items.filter(test.value).slice(0, limit),
      })
    : listed;
}
