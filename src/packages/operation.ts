import type { z } from "zod";

import {
  type Fault,
  isLive,
  type JsonValue,
  LIMITS,
  type LiveResource,
  type ResourceRef,
  resourceRefSchema,
} from "../contracts.ts";
import { toJson } from "../domain/json.ts";
import { localTarget } from "../domain/references.ts";
import {
  faulted,
  type Implementation,
  type OperationContext,
  type Settlement,
  succeed,
} from "../engine/implementation.ts";
import { parseWith } from "../parsing.ts";
import { err, ok, type Result } from "../result.ts";

// How the built-in packages write their operations: arguments read through a
// schema, and a body that ends early with whatever settles the Call.

// A bead type of a built-in package, always under its authority.
export type OwnType = Readonly<{ authority: string; type: string }>;

export type Outcome<T = JsonValue> = Result<T, Settlement>;

export const operation = <S extends z.ZodType>(
  schema: S,
  run: (context: OperationContext, args: z.output<S>) => Promise<Outcome>,
  check: (args: z.output<S>) => string | undefined = () => undefined,
): Implementation => ({
  prepare: ({ arguments: supplied }) => {
    const args = parseWith(schema, supplied);
    const problem = args.ok ? check(args.value) : args.error;
    if (!args.ok || problem !== undefined)
      return err({
        code: "invalid-parameter",
        detail: problem ?? "Invalid arguments",
      });
    return ok(async (context) => {
      const outcome = await run(context, args.value);
      return outcome.ok ? succeed(outcome.value) : outcome.error;
    });
  },
});

export const refused = (
  code: Fault["code"],
  detail: string,
): Result<never, Settlement> => err(faulted({ code, detail }));

// A refusal the operation's signature declares.
export const failed = (error: JsonValue): Result<never, Settlement> =>
  err({ kind: "failure", error });

export const referenceSchema = resourceRefSchema;

// The live resource an operation reads or changes. A pin guards the revision it
// names, since only the current one can be acted on.
export async function located(
  context: OperationContext,
  reference: ResourceRef,
): Promise<Outcome<LiveResource>> {
  const id = localTarget(reference);
  if (id === undefined)
    return refused("invalid-parameter", "The reference is to another scope");
  const resource = (await context.view()).resource(id);
  if (resource === undefined) {
    const retired = await context.read(id);
    return retired === undefined || isLive(retired) ?
        refused("resource-not-found", `${id} does not exist`)
      : refused("resource-erased", `${id} is retired`);
  }
  return reference.rev === undefined || reference.rev === resource.id.rev ?
      ok(resource)
    : refused("revision-mismatch", `${id} has changed since ${reference.rev}`);
}

// The live resource a stored link will name, which follows its target and so
// never keeps a pin.
export async function linkable(
  context: OperationContext,
  reference: ResourceRef,
): Promise<Outcome<LiveResource>> {
  return reference.rev === undefined ?
      located(context, reference)
    : refused("invalid-parameter", "A link cannot name a pinned revision");
}

export async function each<T, R>(
  items: ReadonlyArray<T>,
  run: (item: T) => Promise<Outcome<R>>,
): Promise<Outcome<ReadonlyArray<R>>> {
  const results: R[] = [];
  for (const item of items) {
    const result = await run(item);
    if (!result.ok) return result;
    results.push(result.value);
  }
  return ok(results);
}

// Resources as a read serves them, or a fault in place of a result the
// installed maximum would cut short.
export async function shown(
  context: OperationContext,
  resources: ReadonlyArray<LiveResource>,
): Promise<Outcome<ReadonlyArray<JsonValue>>> {
  const within = whole(resources);
  return within.ok ?
      each(within.value, async ({ id }) =>
        ok(toJson(await context.read(id.id)) ?? null),
      )
    : within;
}

export const whole = <T>(items: ReadonlyArray<T>): Outcome<ReadonlyArray<T>> =>
  items.length > LIMITS.resultMaximum ?
    refused(
      "limit-exceeded",
      `The complete result holds more than ${LIMITS.resultMaximum} entries`,
    )
  : ok(items);

export const distinct = (
  resources: ReadonlyArray<LiveResource>,
): ReadonlyArray<LiveResource> => [
  ...new Map(resources.map((item) => [item.id.id, item] as const)).values(),
];

// Every resource a step reaches from the root, breadth first, each once at its
// fewest hops and the root left out.
export function reached(
  root: LiveResource,
  step: (resource: LiveResource) => ReadonlyArray<LiveResource>,
  depth: number = Number.POSITIVE_INFINITY,
): ReadonlyArray<LiveResource> {
  const seen = new Set([root.id.id]);
  const found: LiveResource[] = [];
  let frontier: ReadonlyArray<LiveResource> = [root];
  for (let hop = 0; hop < depth && frontier.length > 0; hop++) {
    const next: LiveResource[] = [];
    for (const resource of frontier.flatMap(step)) {
      if (seen.has(resource.id.id)) continue;
      seen.add(resource.id.id);
      next.push(resource);
    }
    found.push(...next);
    frontier = next;
  }
  return found;
}

export const isNegative = (value: number | undefined): boolean =>
  value !== undefined && value < 0;
