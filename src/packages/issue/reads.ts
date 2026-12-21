import { z } from "zod";

import type { JsonValue, LiveResource } from "../../contracts.ts";
import { compareCodeUnits } from "../../domain/compare.ts";
import { type ComputedView, refsTo } from "../../domain/computed.ts";
import {
  assigneeOf,
  ISSUE_STATUS,
  statusOf,
} from "../../domain/issue-lifecycle.ts";
import { memberOf } from "../../domain/json.ts";
import type { OperationContext } from "../../engine/implementation.ts";
import { ok } from "../../result.ts";
import { actorOf } from "../actors.ts";
import { operation, type Outcome, shown } from "../operation.ts";
import {
  byPriority,
  issuesIn,
  limitSchema,
  typeFilterSchema,
} from "./arguments.ts";
import { isReady } from "./computed.ts";
import { isBlocked, isClosed } from "./dependencies.ts";
import { ISSUE_PACKAGE } from "./types.ts";

// The reads over issues, each from one snapshot.

type Selection = Readonly<{
  type?: string | undefined;
  excludeType?: string | undefined;
  assignee?: string | undefined;
}>;

async function selected(
  context: OperationContext,
  { assignee, ...types }: Selection,
  matches: (view: ComputedView, issue: LiveResource) => boolean,
): Promise<Outcome<ReadonlyArray<LiveResource>>> {
  const view = await context.view();
  const issues = issuesIn(view, types);
  return issues.ok ?
      ok(
        byPriority(
          issues.value.filter(
            (issue) =>
              (assignee === undefined || assigneeOf(issue.body) === assignee) &&
              matches(view, issue),
          ),
        ),
      )
    : issues;
}

export const listReadyWork = operation(
  z.strictObject({
    ...typeFilterSchema,
    assignee: z.string().optional(),
    limit: limitSchema.optional(),
  }),
  async (context, { limit, ...selection }) => {
    const ready = await selected(context, selection, isReady);
    return ready.ok ? shown(context, ready.value.slice(0, limit)) : ready;
  },
);

export const countReadyWork = operation(
  z.strictObject(typeFilterSchema),
  async (context, selection) => {
    const ready = await selected(context, selection, isReady);
    return ready.ok ? ok(ready.value.length) : ready;
  },
);

export const listBlockedIssues = operation(
  z.strictObject({
    type: typeFilterSchema.type,
    limit: limitSchema.optional(),
  }),
  async (context, { limit, type }) => {
    const blocked = await selected(context, { type }, isBlocked);
    return blocked.ok ? shown(context, blocked.value.slice(0, limit)) : blocked;
  },
);

// A summary is served as a representation but kept nowhere, so its reserved
// identity names no resource.
const summary = (
  type: string,
  id: string,
  body: Readonly<Record<string, JsonValue>>,
): JsonValue => ({
  id: { id: `sys/issue/${id}` },
  type,
  authority: ISSUE_PACKAGE.authority,
  body,
});

const tally = (names: ReadonlyArray<string>): JsonValue => {
  const counts = new Map<string, number>();
  for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
  return Object.fromEntries(
    [...counts].toSorted(([left], [right]) => compareCodeUnits(left, right)),
  );
};

export const getContext = operation(
  z.strictObject({ assignee: z.string().optional() }),
  async (context, args) => {
    const view = await context.view();
    const issues = issuesIn(view);
    if (!issues.ok) return issues;
    const actor = args.assignee ?? actorOf(context.provenance);
    const open = byPriority(issues.value.filter((issue) => !isClosed(issue)));
    const own = open.filter(({ body }) => assigneeOf(body) === actor);
    return ok(
      summary("IssueContext", "context", {
        ...(actor === "" ? {} : { assignee: actor }),
        inProgress: refsTo(
          own.filter(({ body }) => statusOf(body) === ISSUE_STATUS.inProgress),
        ),
        assigned: refsTo(own),
        blocked: refsTo(own.filter((issue) => isBlocked(view, issue))),
        ready: refsTo(
          open.filter(
            (issue) =>
              assigneeOf(issue.body) === undefined && isReady(view, issue),
          ),
        ),
        pinned: refsTo(
          open.filter(({ body }) => memberOf(body, "pinned") === true),
        ),
      }),
    );
  },
);

export const getStats = operation(z.strictObject({}), async (context) => {
  const view = await context.view();
  const issues = issuesIn(view);
  if (!issues.ok) return issues;
  const open = issues.value.filter((issue) => !isClosed(issue));
  return ok(
    summary("IssueStats", "stats", {
      total: issues.value.length,
      open: open.length,
      closed: issues.value.length - open.length,
      ready: open.filter((issue) => isReady(view, issue)).length,
      blocked: open.filter((issue) => isBlocked(view, issue)).length,
      byStatus: tally(issues.value.map(({ body }) => statusOf(body) ?? "")),
      byType: tally(issues.value.map(({ type }) => type)),
      byAssignee: tally(open.flatMap(({ body }) => assigneeOf(body) ?? [])),
    }),
  );
});
