import { z } from "zod";

import {
  type Fault,
  LIMITS,
  type LiveResource,
  type Metadata,
  type ResourceRef,
} from "../../contracts.ts";
import type { TypeRef } from "../../contracts/model.ts";
import { type ComputedView, isInstance } from "../../domain/computed.ts";
import { isJsonObject, memberOf } from "../../domain/json.ts";
import type { Catalog } from "../../domain/packages/catalog.ts";
import {
  resolveWrittenType,
  typeOf,
} from "../../domain/packages/resolution.ts";
import { type OperationContext, valueOf } from "../../engine/implementation.ts";
import { err, ok, type Result } from "../../result.ts";
import { linkable, located, type Outcome, refused } from "../operation.ts";
import { ISSUE } from "./types.ts";

// What the issue operations share: finding the issue a reference names,
// selecting issues by type, and storing the body a transition leaves.

const asIssue = (
  context: OperationContext,
  found: Outcome<LiveResource>,
): Outcome<LiveResource> =>
  !found.ok || isInstance(context, found.value, ISSUE) ?
    found
  : refused("invalid-parameter", `${found.value.id.id} is not an Issue`);

export const issueAt = async (
  context: OperationContext,
  reference: ResourceRef,
): Promise<Outcome<LiveResource>> =>
  asIssue(context, await located(context, reference));

export const linkableIssue = async (
  context: OperationContext,
  reference: ResourceRef,
): Promise<Outcome<LiveResource>> =>
  asIssue(context, await linkable(context, reference));

export const bodyOf = ({ body }: LiveResource): Metadata =>
  isJsonObject(body) ? body : {};

// Stores the whole body an operation leaves, readonly members included.
export const store = async (
  context: OperationContext,
  { id }: LiveResource,
  body: Metadata,
  recorded?: Metadata,
): Promise<Outcome> =>
  valueOf(
    await context.maintain(
      { target: { id: id.id }, body: { kind: "replace", value: body } },
      recorded,
    ),
  );

export const typeFilterSchema = {
  type: z.string().optional(),
  excludeType: z.string().optional(),
};
export const limitSchema = z.int().positive().max(LIMITS.resultMaximum);

function issueType(catalog: Catalog, type: string): Result<TypeRef, Fault> {
  const resolved = resolveWrittenType(catalog, { type });
  if (!resolved.ok) return resolved;
  return resolved.value.kind === "installed" ?
      ok(typeOf(resolved.value))
    : err({
        code: "invalid-parameter",
        detail: `${type} is not an installed type`,
      });
}

type TypeFilter = Readonly<{
  type?: string | undefined;
  excludeType?: string | undefined;
}>;

// The issues of the scope in creation order, those of a type and its
// refinements or without them.
export function issuesIn(
  view: ComputedView,
  { type, excludeType }: TypeFilter = {},
): Outcome<ReadonlyArray<LiveResource>> {
  const tests: ((issue: LiveResource) => boolean)[] = [];
  for (const [name, wanted] of [
    [type, true],
    [excludeType, false],
  ] as const) {
    if (name === undefined) continue;
    const resolved = issueType(view.catalog, name);
    if (!resolved.ok)
      return refused(
        "invalid-parameter",
        resolved.error.detail ?? `${name} is not an installed type`,
      );
    tests.push((issue) => isInstance(view, issue, resolved.value) === wanted);
  }
  return ok(
    view.resources.filter(
      (resource) =>
        isInstance(view, resource, ISSUE) &&
        tests.every((test) => test(resource)),
    ),
  );
}

const priorityOf = ({ body }: LiveResource): number => {
  const priority = memberOf(body, "priority");
  return typeof priority === "number" ? priority : Number.POSITIVE_INFINITY;
};

// Most urgent first, and first come among equals.
export const byPriority = (
  issues: ReadonlyArray<LiveResource>,
): ReadonlyArray<LiveResource> =>
  issues.toSorted((left, right) => priorityOf(left) - priorityOf(right));
