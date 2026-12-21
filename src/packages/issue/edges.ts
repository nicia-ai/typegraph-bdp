import { z } from "zod";

import {
  type JsonValue,
  type LiveResource,
  type Metadata,
  metadataSchema,
  type ResourceRef,
} from "../../contracts.ts";
import { refTo } from "../../domain/computed.ts";
import { toJson, withMembers } from "../../domain/json.ts";
import type { OperationContext } from "../../engine/implementation.ts";
import { ok, requireDefined } from "../../result.ts";
import { actorOf } from "../actors.ts";
import {
  distinct,
  failed,
  isNegative,
  operation,
  type Outcome,
  reached,
  referenceSchema,
  refused,
  shown,
  whole,
} from "../operation.ts";
import {
  bodyOf,
  issueAt,
  issuesIn,
  linkableIssue,
  store,
} from "./arguments.ts";
import { schedulingCycles } from "./cycles.ts";
import {
  blockingEntries,
  dependenciesIn,
  entriesOf,
  type Entry,
  isClosed,
  isScheduling,
  PARENT_CHILD,
  parentOf,
} from "./dependencies.ts";
import { dependencyTags } from "./types.ts";

// The operations over what an issue depends on. The issue that depends stores
// the link, so each change writes that issue, and `relates-to` both.

const DEFAULT_TYPE = "blocks";
const MUTUAL = "relates-to";

const typeSchema = z
  .string()
  .refine((name) => Object.hasOwn(dependencyTags, name), {
    error: "Unknown dependency type",
  });

const isScheduled = (spelling: string): boolean =>
  isScheduling({ type: dependencyTags[spelling] ?? "" });

type Link = Readonly<{
  source: LiveResource;
  target: LiveResource;
  spelling: string;
  members: Metadata;
}>;

const entryTo = (
  { catalog }: OperationContext,
  source: LiveResource,
  target: string,
): Entry | undefined =>
  entriesOf(catalog, source).find((entry) => entry.target === target);

const valuesOf = (
  { catalog }: OperationContext,
  issue: LiveResource,
): ReadonlyArray<Entry> =>
  entriesOf(catalog, issue).filter(({ spelling }) => spelling !== PARENT_CHILD);

const withValues = (
  issue: LiveResource,
  values: ReadonlyArray<Metadata>,
): Metadata => withMembers(bodyOf(issue), { dependencies: values });

// Why the pair cannot take this link, judged before either owner changes.
function linkProblem(
  context: OperationContext,
  { source, target, spelling }: Link,
): Outcome<undefined> {
  const existing = entryTo(context, source, target.id.id);
  if (existing !== undefined && existing.spelling !== spelling)
    return failed({
      kind: "already-exists",
      existingType: existing.type,
      requestedType: requireDefined(dependencyTags[spelling], spelling),
    });
  const hasParent = Object.hasOwn(bodyOf(source), "parent");
  return spelling === PARENT_CHILD && existing === undefined && hasParent ?
      failed({ kind: "existing-parent" })
    : ok(undefined);
}

function link(
  context: OperationContext,
  { source, target, spelling, members }: Link,
): Promise<Outcome> {
  const { id } = target.id;
  if (spelling === PARENT_CHILD)
    return store(
      context,
      source,
      withMembers(bodyOf(source), { parent: refTo(id) }),
    );
  const values = valuesOf(context, source);
  const known = values.some((entry) => entry.target === id);
  const actor = actorOf(context.provenance);
  return store(
    context,
    source,
    withValues(
      source,
      known ?
        values.map((entry) =>
          entry.target === id ? { ...entry.value, ...members } : entry.value,
        )
      : [
          ...values.map(({ value }) => value),
          {
            kind: spelling,
            target: refTo(id),
            ...members,
            ...(actor === "" ? {} : { createdBy: actor }),
            createdAt: context.at,
          },
        ],
    ),
  );
}

export const addDependency = operation(
  z.strictObject({
    source: referenceSchema,
    target: referenceSchema,
    type: typeSchema.optional(),
    threadId: z.string().optional(),
    metadata: metadataSchema.optional(),
  }),
  async (context, { type: spelling = DEFAULT_TYPE, ...args }) => {
    const source = await issueAt(context, args.source);
    if (!source.ok) return source;
    const target = await linkableIssue(context, args.target);
    if (!target.ok) return target;
    if (source.value.id.id === target.value.id.id)
      return failed({ kind: "self-link" });
    const { threadId, metadata } = args;
    const members = withMembers({}, { threadId, metadata });
    const forward: Link = {
      source: source.value,
      target: target.value,
      spelling,
      members,
    };
    const links =
      spelling === MUTUAL ?
        [forward, { ...forward, source: target.value, target: source.value }]
      : [forward];
    for (const item of links) {
      const problem = linkProblem(context, item);
      if (!problem.ok) return problem;
    }
    if (isScheduled(spelling)) {
      const view = await context.view();
      const { id } = source.value.id;
      const closes = reached(
        target.value,
        dependenciesIn(view, isScheduling),
      ).some((issue) => issue.id.id === id);
      if (closes)
        return failed({
          kind: "would-cycle",
          source: refTo(id),
          blocker: refTo(target.value.id.id),
          blockerIsAncestor: reached(source.value, (issue) => {
            const parent = parentOf(view, issue);
            return parent === undefined ? [] : [parent];
          }).some((issue) => issue.id.id === target.value.id.id),
        });
    }
    const [first, second] = links;
    const reply = await link(context, requireDefined(first, "A link"));
    if (!reply.ok || second === undefined) return reply;
    const reverse = await link(context, second);
    return reverse.ok ? reread(context, source.value) : reverse;
  },
  ({ type, threadId, metadata }) =>
    (
      type === PARENT_CHILD &&
      (threadId !== undefined || metadata !== undefined)
    ) ?
      "A parent carries no thread or metadata"
    : undefined,
);

// The second write can change what the first one's reply computes.
const reread = async (
  context: OperationContext,
  { id }: LiveResource,
): Promise<Outcome> => ok(toJson(await context.read(id.id)) ?? null);

const unlink = (
  context: OperationContext,
  issue: LiveResource,
  entry: Entry,
): Promise<Outcome> =>
  store(
    context,
    issue,
    entry.spelling === PARENT_CHILD ?
      withMembers(bodyOf(issue), { parent: undefined })
    : withValues(
        issue,
        valuesOf(context, issue)
          .filter(({ target }) => target !== entry.target)
          .map(({ value }) => value),
      ),
  );

export const removeDependency = operation(
  z.strictObject({ source: referenceSchema, target: referenceSchema }),
  async (context, args) => {
    const source = await issueAt(context, args.source);
    if (!source.ok) return source;
    const target = await linkableIssue(context, args.target);
    if (!target.ok) return target;
    const { id } = target.value.id;
    const entry = entryTo(context, source.value, id);
    if (entry === undefined)
      return refused(
        "resource-not-found",
        `${source.value.id.id} does not depend on ${id}`,
      );
    const reply = await unlink(context, source.value, entry);
    if (!reply.ok || entry.spelling !== MUTUAL) return reply;
    const back = entryTo(context, target.value, source.value.id.id);
    if (back?.spelling !== MUTUAL) return reply;
    const reverse = await unlink(context, target.value, back);
    return reverse.ok ? reread(context, source.value) : reverse;
  },
);

const delivered = ({ id }: LiveResource, { value }: Entry): JsonValue => ({
  source: toJson(id) ?? null,
  dependency: value,
});

type EdgeFilter = Readonly<{
  source?: ResourceRef | undefined;
  type?: string | undefined;
}>;
const edgeFilter = {
  source: referenceSchema.optional(),
  type: typeSchema.optional(),
};

async function edgesIn(
  context: OperationContext,
  { source, type }: EdgeFilter,
): Promise<Outcome<ReadonlyArray<JsonValue>>> {
  const owners = await ownersOf(context, source);
  return owners.ok ?
      ok(
        owners.value.flatMap((issue) =>
          entriesOf(context.catalog, issue)
            .filter(({ spelling }) => type === undefined || spelling === type)
            .map((entry) => delivered(issue, entry)),
        ),
      )
    : owners;
}

async function ownersOf(
  context: OperationContext,
  reference: ResourceRef | undefined,
): Promise<Outcome<ReadonlyArray<LiveResource>>> {
  if (reference === undefined) return issuesIn(await context.view());
  const issue = await issueAt(context, reference);
  return issue.ok ? ok([issue.value]) : issue;
}

export const listDependencies = operation(
  z.strictObject(edgeFilter),
  async (context, args) => {
    const edges = await edgesIn(context, args);
    return edges.ok ? whole(edges.value) : edges;
  },
);

export const countDependencyEdges = operation(
  z.strictObject(edgeFilter),
  async (context, args) => {
    const edges = await edgesIn(context, args);
    return edges.ok ? ok(edges.value.length) : edges;
  },
);

export const listRelatedIssues = operation(
  z.strictObject({ ...edgeFilter, source: referenceSchema }),
  async (context, { source, type }) => {
    const issue = await issueAt(context, source);
    if (!issue.ok) return issue;
    const related = dependenciesIn(
      await context.view(),
      ({ spelling }) => type === undefined || spelling === type,
    );
    return shown(context, distinct(related(issue.value)));
  },
);

export const getDependencyTree = operation(
  z.strictObject({ root: referenceSchema, maxDepth: z.int().optional() }),
  async (context, { root, maxDepth }) => {
    const issue = await issueAt(context, root);
    if (!issue.ok) return issue;
    const next = dependenciesIn(await context.view());
    return shown(context, [
      issue.value,
      ...reached(issue.value, next, maxDepth),
    ]);
  },
  ({ maxDepth }) =>
    isNegative(maxDepth) ? "The depth is negative" : undefined,
);

export const listDependencyCycles = operation(
  z.strictObject({}),
  async (context) => {
    const view = await context.view();
    const issues = issuesIn(view);
    if (!issues.ok) return issues;
    const cycles: JsonValue[] = [];
    for (const cycle of schedulingCycles(
      issues.value,
      dependenciesIn(view, isScheduling),
    )) {
      const read = await shown(context, cycle);
      if (!read.ok) return read;
      cycles.push(read.value);
    }
    return whole(cycles);
  },
);

export const listBlockingDependencies = operation(
  z.strictObject({ issue: referenceSchema.optional() }),
  async (context, args) => {
    const owners = await ownersOf(context, args.issue);
    if (!owners.ok) return owners;
    const view = await context.view();
    return whole(
      owners.value
        .filter((issue) => !isClosed(issue))
        .flatMap((issue) =>
          blockingEntries(view, issue).map(({ entry }) =>
            delivered(issue, entry),
          ),
        ),
    );
  },
);
