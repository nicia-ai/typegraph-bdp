import { z } from "zod";

import type { JsonValue, LiveResource, ResourceRef } from "../../contracts.ts";
import type { TypeRef } from "../../contracts/model.ts";
import { type ComputedView, isInstance, refTo } from "../../domain/computed.ts";
import { memberOf, toJsonObject } from "../../domain/json.ts";
import { rank } from "../../domain/search.ts";
import { byId } from "../../domain/sort.ts";
import type {
  Implementation,
  OperationContext,
} from "../../engine/implementation.ts";
import { ok } from "../../result.ts";
import {
  distinct,
  isNegative,
  located,
  operation,
  type Outcome,
  reached,
  referenceSchema,
  refused,
  shown,
  whole,
} from "../operation.ts";
import {
  childrenIn,
  parentsIn,
  predecessorsIn,
  referencesFrom,
  referrersTo,
  requirementsIn,
  requirersIn,
  type Step,
  SUBJECT_TO,
  subjectsIn,
  successorsIn,
  targetsOf,
} from "./links.ts";
import { CONSTRAINT, MEMORY } from "./types.ts";

// The reads over memories, each from one snapshot.

const DEFAULT_DEPTH = 1000;

const contentOf = (value: JsonValue): JsonValue => {
  const body = memberOf(value, "body");
  return toJsonObject({
    title: memberOf(body, "title"),
    status: memberOf(body, "status"),
    body: memberOf(body, "body"),
  });
};

// A memory's content, without the resource around it.
export const viewOf = (memory: Outcome): Outcome =>
  memory.ok ? ok(contentOf(memory.value)) : memory;

const summaryOf = ({ id, body }: LiveResource): JsonValue =>
  toJsonObject({
    ref: refTo(id.id),
    title: memberOf(body, "title"),
    status: memberOf(body, "status"),
  });

function summaries(memories: ReadonlyArray<LiveResource>): Outcome {
  const within = whole(memories);
  return within.ok ? ok(within.value.map(summaryOf)) : within;
}

async function rootOf(
  context: OperationContext,
  reference: ResourceRef,
  type: TypeRef,
): Promise<Outcome<LiveResource>> {
  const root = await located(context, reference);
  return !root.ok || isInstance(context, root.value, type) ?
      root
    : refused("invalid-parameter", `The reference names no ${type.type}`);
}

const depth = z.int().optional();
const negativeDepth = (
  args: Readonly<{ depth?: number | undefined }>,
): string | undefined =>
  isNegative(args.depth) ? "The depth is negative" : undefined;

const walk = (
  type: TypeRef,
  step: (view: ComputedView) => Step,
): Implementation =>
  operation(
    z.strictObject({ root: referenceSchema, depth }),
    async (context, args) => {
      const root = await rootOf(context, args.root, type);
      return root.ok ?
          summaries(
            reached(
              root.value,
              step(await context.view()),
              args.depth ?? DEFAULT_DEPTH,
            ),
          )
        : root;
    },
    negativeDepth,
  );

const hop = (
  type: TypeRef,
  step: (view: ComputedView) => Step,
): Implementation =>
  operation(
    z.strictObject({ root: referenceSchema }),
    async (context, args) => {
      const root = await rootOf(context, args.root, type);
      return root.ok ?
          summaries(distinct(step(await context.view())(root.value)))
        : root;
    },
  );

export const getSuccessorChain = walk(MEMORY, successorsIn);
export const listSupersedes = hop(MEMORY, predecessorsIn);
export const listRequirements = walk(CONSTRAINT, requirementsIn);
export const listRequiredBy = hop(CONSTRAINT, requirersIn);
export const getSubrequirements = walk(CONSTRAINT, childrenIn);
export const getParent = hop(CONSTRAINT, parentsIn);

export const listReferences = operation(
  z.strictObject({ root: referenceSchema, depth }),
  async (context, args) => {
    const root = await located(context, args.root);
    if (!root.ok) return root;
    const step = referencesFrom(await context.view());
    return shown(
      context,
      reached(root.value, step, args.depth ?? DEFAULT_DEPTH),
    );
  },
  negativeDepth,
);

export const listReferencedBy = operation(
  z.strictObject({ root: referenceSchema }),
  async (context, args) => {
    const root = await located(context, args.root);
    return root.ok ?
        shown(context, distinct(referrersTo(await context.view())(root.value)))
      : root;
  },
);

// Only the subject's own obligations start the walk. What they require follows,
// and what governs them does not.
export const listConstraints = operation(
  z.strictObject({ subject: referenceSchema }),
  async (context, args) => {
    const subject = await located(context, args.subject);
    if (!subject.ok) return subject;
    const view = await context.view();
    const governs = isInstance(view, subject.value, MEMORY);
    const requirements = requirementsIn(view);
    return summaries(
      reached(subject.value, (resource) =>
        resource.id.id !== subject.value.id.id ? requirements(resource)
        : governs ? targetsOf(view, resource, SUBJECT_TO)
        : [],
      ),
    );
  },
);

export const listSubjects = operation(
  z.strictObject({ constraint: referenceSchema }),
  async (context, args) => {
    const constraint = await rootOf(context, args.constraint, CONSTRAINT);
    return constraint.ok ?
        shown(
          context,
          distinct(subjectsIn(await context.view())(constraint.value)),
        )
      : constraint;
  },
);

export const recall = operation(
  z.strictObject({ key: referenceSchema }),
  async (context, { key }) => {
    const memory = await rootOf(context, key, MEMORY);
    return memory.ok ? ok(contentOf(toJsonObject(memory.value))) : memory;
  },
);

export const memories = operation(
  z.strictObject({ searchText: z.string().optional() }),
  async (context, { searchText }) => {
    const { resources, catalog } = await context.view();
    const all = resources
      .filter((resource) => isInstance({ catalog }, resource, MEMORY))
      .toSorted(byId);
    return summaries(
      searchText === undefined || searchText.trim() === "" ?
        all
      : rank(all, searchText).map(({ resource }) => resource),
    );
  },
);
