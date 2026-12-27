import type { Fault, LiveResource, Metadata } from "../../contracts.ts";
import { type ComputedView, isInstance } from "../../domain/computed.ts";
import {
  applyIssue,
  assigneeOf,
  hasClosed,
  isDone,
  ISSUE_STATUS,
  type IssueEvent,
  issueState,
  planIssue,
  statusOf,
} from "../../domain/issue-lifecycle.ts";
import { memberOf } from "../../domain/json.ts";
import type {
  PackageExtension,
  Restore,
} from "../../domain/packages/extension.ts";
import type { TypeWrites } from "../../engine/implementation.ts";
import { err, ok, type Result } from "../../result.ts";
import { actorOf } from "../actors.ts";
import { completing } from "../writes.ts";
import {
  blockersOf,
  entriesOf,
  hasKnownGate,
  openChildrenOf,
} from "./dependencies.ts";
import { ISSUE } from "./types.ts";

// The workflow a plain Core edit goes through, the same as the operations that
// name each transition.

type Bodies = Readonly<{ before: LiveResource["body"]; after: Metadata }>;

const closes = (body: Metadata): boolean => isDone(body) || hasClosed(body);

const defers = ({ before, after }: Bodies): boolean => {
  const until = memberOf(after, "deferUntil");
  return (
    (until !== undefined && until !== memberOf(before, "deferUntil")) ||
    (statusOf(after) === ISSUE_STATUS.deferred &&
      statusOf(before) !== ISSUE_STATUS.deferred)
  );
};

// What an edit does to the workflow, if anything. A closed issue reopens when
// its status no longer says done, and one still done keeps the time it closed.
function eventOf({ before, after }: Bodies): IssueEvent | undefined {
  if (hasClosed(before))
    return !isDone(after) && (isDone(before) || !hasClosed(after)) ?
        { kind: "reopen" }
      : undefined;
  if (closes(after)) return { kind: "close", force: false };
  if (assigneeOf(before) !== assigneeOf(after)) return { kind: "reassign" };
  return defers({ before, after }) ? { kind: "defer" } : undefined;
}

// Links are judged as they were and as the edit leaves them, so one edit cannot
// both close an issue and drop what keeps it open.
function closingProblem(
  view: ComputedView,
  issue: LiveResource,
  after: Metadata,
): Fault | undefined {
  const isBlocked = [issue, { ...issue, body: after }].some(
    (version) => blockersOf(view, version).length > 0,
  );
  const open = openChildrenOf(view, issue.id.id).length;
  return (
    isBlocked ?
      { code: "referential-integrity", detail: "Open issues block this one" }
    : open > 0 ?
      {
        code: "referential-integrity",
        detail: `${open} children are still open`,
      }
    : undefined
  );
}

function edited(
  input: Readonly<{
    view: ComputedView;
    current: LiveResource;
    after: Metadata;
    actor: string;
    at: string;
  }>,
): Result<Metadata, Fault> {
  const { view, current, after, actor, at } = input;
  const event = eventOf({ before: current.body, after });
  if (event === undefined) return ok(after);
  const effect = planIssue(issueState(current.body, at), event, actor);
  if (!effect.ok)
    return err({
      code: "forbidden",
      detail: "Another actor holds the claim",
    });
  const problem =
    event.kind === "close" ? closingProblem(view, current, after) : undefined;
  return problem === undefined ?
      ok(applyIssue(after, effect.value, { actor, at }))
    : err(problem);
}

export const issueWrites: TypeWrites = {
  Issue: {
    // Only the dependency operations fill the set an issue starts with.
    create: completing((body, { at, provenance }) => {
      const created = { ...body, dependencies: [] };
      return Promise.resolve(
        ok(
          closes(created) ?
            applyIssue(created, "close", { actor: actorOf(provenance), at })
          : created,
        ),
      );
    }),
    update: completing(async (body, context, { current }) => {
      const { at, provenance } = context;
      const actor = actorOf(provenance);
      const after = { dependencies: [], ...body };
      if (current === undefined || !isInstance(context, current, ISSUE))
        return ok(
          closes(after) ? applyIssue(after, "close", { actor, at }) : after,
        );
      return edited({ view: await context.view(), current, after, actor, at });
    }),
  },
};

// A backup keeps who an issue is assigned to but not their lease, and cannot
// take the issue from whoever holds one here.
const restoreIssue: Restore = (body, { current, at }) => {
  const acting = { actor: "", at };
  const effect = planIssue(
    issueState(current?.body ?? {}, at),
    { kind: "restore" },
    acting.actor,
  );
  return effect.ok ?
      ok(applyIssue(body, effect.value, acting))
    : err({ code: "forbidden", detail: "An active claim holds this issue" });
};

export const issueRules: PackageExtension = {
  restores: { Issue: restoreIssue },
  invariants: {
    Issue: (issue, { catalog }) => {
      if (isDone(issue.body) && !hasClosed(issue.body))
        return {
          code: "validation-failed",
          detail: "A closed issue needs the time it closed",
        };
      const unknown = entriesOf(catalog, issue).find(
        (entry) => !hasKnownGate(entry),
      );
      return unknown === undefined ? undefined : (
          {
            code: "validation-failed",
            detail: `The wait on ${unknown.target} names an unknown gate`,
          }
        );
    },
  },
};
