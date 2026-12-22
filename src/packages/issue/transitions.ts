import { z } from "zod";

import {
  isLive,
  type LiveResource,
  type Metadata,
  timestampSchema,
} from "../../contracts.ts";
import { filterSchema } from "../../contracts/conditions.ts";
import { refsTo } from "../../domain/computed.ts";
import {
  applyIssue,
  assigneeOf,
  deferredUntil,
  type IssueEvent,
  type IssueRefusal,
  issueState,
  planIssue,
} from "../../domain/issue-lifecycle.ts";
import { withMembers } from "../../domain/json.ts";
import { compileFilter } from "../../domain/predicate.ts";
import type { OperationContext } from "../../engine/implementation.ts";
import { ok, type Result } from "../../result.ts";
import { actorOf } from "../actors.ts";
import {
  each,
  failed,
  operation,
  type Outcome,
  referenceSchema,
  refused,
} from "../operation.ts";
import {
  bodyOf,
  byPriority,
  issueAt,
  issuesIn,
  store,
  typeFilterSchema,
} from "./arguments.ts";
import { isReady } from "./computed.ts";
import { blockersOf, openChildrenOf } from "./dependencies.ts";

// The operations that move an issue through the workflow and its claim.

// The body an event leaves, or why the workflow refuses it.
function moved(
  { provenance, at }: OperationContext,
  issue: LiveResource,
  event: IssueEvent,
): Result<Metadata, IssueRefusal> {
  const actor = actorOf(provenance);
  const planned = planIssue(issueState(issue.body, at), event, actor);
  return planned.ok ?
      ok(applyIssue(bodyOf(issue), planned.value, { actor, at }))
    : planned;
}

// Stores what an event leaves, or fails with the refusal its operation declares.
const move = async (
  context: OperationContext,
  issue: LiveResource,
  event: IssueEvent,
): Promise<Outcome> => {
  const body = moved(context, issue, event);
  return body.ok ?
      store(context, issue, body.value)
    : failed({ kind: body.error });
};

// A claim belongs to someone, so an unattributed Call cannot make one.
const unattributed = ({
  provenance,
}: OperationContext): Outcome<never> | undefined =>
  actorOf(provenance) === "" ?
    refused(
      "invalid-parameter",
      "A claim needs a principal in the request's provenance",
    )
  : undefined;

export const claimIssue = operation(
  z.strictObject({ issue: referenceSchema }),
  async (context, args) => {
    const refusal = unattributed(context);
    if (refusal !== undefined) return refusal;
    const issue = await issueAt(context, args.issue);
    return issue.ok ? move(context, issue.value, { kind: "claim" }) : issue;
  },
);

export const claimNextIssue = operation(
  z.strictObject({ type: typeFilterSchema.type }),
  async (context, { type }) => {
    const refusal = unattributed(context);
    if (refusal !== undefined) return refusal;
    const view = await context.view();
    const issues = issuesIn(view, { type });
    if (!issues.ok) return issues;
    const [next] = byPriority(
      issues.value.filter(
        (issue) => assigneeOf(issue.body) === undefined && isReady(view, issue),
      ),
    );
    return next === undefined ?
        failed({ kind: "none-ready" })
      : move(context, next, { kind: "claim" });
  },
);

export const releaseIssue = operation(
  z.strictObject({
    issue: referenceSchema,
    ifAssignee: z.string().optional(),
  }),
  async (context, { ifAssignee, ...args }) => {
    const issue = await issueAt(context, args.issue);
    return issue.ok ?
        move(context, issue.value, { kind: "release", ifAssignee })
      : issue;
  },
);

export const heartbeatIssue = operation(
  z.strictObject({ issue: referenceSchema }),
  async (context, args) => {
    const issue = await issueAt(context, args.issue);
    return issue.ok ? move(context, issue.value, { kind: "heartbeat" }) : issue;
  },
);

export const closeIssue = operation(
  z.strictObject({
    issue: referenceSchema,
    closeReason: z.string().optional(),
    force: z.boolean().optional(),
  }),
  async (context, { closeReason, force = false, ...args }) => {
    const issue = await issueAt(context, args.issue);
    if (!issue.ok) return issue;
    const body = moved(context, issue.value, { kind: "close", force });
    if (!body.ok)
      return failed({
        kind: body.error === "held" ? "not-assignee" : "already-closed",
      });
    const view = await context.view();
    const blockers = force ? [] : blockersOf(view, issue.value);
    if (blockers.length > 0)
      return failed({ kind: "direct-blockers", blockers: refsTo(blockers) });
    const openChildren =
      force ? 0 : openChildrenOf(view, issue.value.id.id).length;
    return openChildren > 0 ?
        failed({ kind: "not-closable", openChildren })
      : store(context, issue.value, withMembers(body.value, { closeReason }));
  },
);

// Issue has no member for why it reopened, so the revision's provenance says.
const REOPEN_REASON = "issue.reopenReason";

export const reopenIssue = operation(
  z.strictObject({ issue: referenceSchema, reason: z.string().optional() }),
  async (context, { reason, ...args }) => {
    const claimed = context.provenance?.metadata?.[REOPEN_REASON];
    if (reason !== undefined && claimed !== undefined && claimed !== reason)
      return refused(
        "invalid-parameter",
        `The provenance metadata gives another ${REOPEN_REASON}`,
      );
    const issue = await issueAt(context, args.issue);
    if (!issue.ok) return issue;
    const body = moved(context, issue.value, { kind: "reopen" });
    return body.ok ?
        store(
          context,
          issue.value,
          body.value,
          reason === undefined ? undefined : { [REOPEN_REASON]: reason },
        )
      : failed({ kind: body.error });
  },
);

export const deferIssue = operation(
  z.strictObject({
    issue: referenceSchema,
    until: timestampSchema.optional(),
  }),
  async (context, { until, ...args }) => {
    const issue = await issueAt(context, args.issue);
    if (!issue.ok) return issue;
    const body = moved(context, issue.value, { kind: "defer" });
    if (body.ok)
      return store(context, issue.value, deferredUntil(body.value, until));
    return body.error === "held" ?
        refused("forbidden", "Another actor holds the claim")
      : refused("validation-failed", "A closed issue cannot be deferred");
  },
);

export const reclaimIssues = operation(
  z.strictObject({ where: filterSchema.optional() }),
  async (context, { where }) => {
    const matches =
      where === undefined ? undefined : compileFilter(context.catalog, where);
    if (matches?.ok === false)
      return refused(
        "invalid-parameter",
        matches.error.detail ?? "Invalid filter",
      );
    const issues = issuesIn(await context.view());
    if (!issues.ok) return issues;
    const lapsed: Readonly<{ issue: LiveResource; body: Metadata }>[] = [];
    for (const issue of issues.value) {
      const body = moved(context, issue, { kind: "reclaim" });
      if (!body.ok) continue;
      const shown = await context.read(issue.id.id);
      if (
        matches === undefined ||
        (shown !== undefined && isLive(shown) && matches.value(shown))
      )
        lapsed.push({ issue, body: body.value });
    }
    return each(lapsed, ({ issue, body }) => store(context, issue, body));
  },
);
