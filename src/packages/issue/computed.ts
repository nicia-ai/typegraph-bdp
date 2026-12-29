import type { JsonValue, LiveResource } from "../../contracts.ts";
import { type ComputedView, inverseOf, refsTo } from "../../domain/computed.ts";
import { ISSUE_STATUS } from "../../domain/issue-lifecycle.ts";
import { memberOf } from "../../domain/json.ts";
import type {
  ComputedProperties,
  ComputeProperty,
} from "../../domain/packages/extension.ts";
import { ok } from "../../result.ts";
import { ANNOTATION_TARGET, COMMENT, LABEL } from "../annotation/types.ts";
import {
  blockersOf,
  childrenOf,
  isBlocked,
  isClosed,
  isDependency,
  parentOf,
} from "./dependencies.ts";
import { ISSUE } from "./types.ts";

const computing =
  (
    value: (issue: LiveResource, view: ComputedView) => JsonValue | undefined,
  ): ComputeProperty =>
  (issue, view) =>
    ok(value(issue, view));

// Whoever the revision being served says began this period of its existence,
// when that is one principal and no doubt about it.
function creatorOf({ provenance }: LiveResource): string | undefined {
  const [only, other] = new Set(
    provenance?.creation?.principals.map(({ id }) => id),
  );
  return other === undefined ? only : undefined;
}

const dependentsOf = (
  view: ComputedView,
  { id }: LiveResource,
): ReadonlyArray<LiveResource> =>
  view
    .referrals(id.id)
    .filter(({ occurrence }) => isDependency(occurrence))
    .map(({ owner }) => owner);

function isDeferred(
  view: ComputedView,
  issue: LiveResource | undefined,
): boolean {
  const until = memberOf(issue?.body, "deferUntil");
  if (memberOf(issue?.body, "status") === ISSUE_STATUS.deferred) return true;
  return typeof until === "string" && Date.parse(until) > Date.parse(view.now);
}

export const isReady = (view: ComputedView, issue: LiveResource): boolean =>
  memberOf(issue.body, "status") === ISSUE_STATUS.open &&
  !isClosed(issue) &&
  !isBlocked(view, issue) &&
  !isDeferred(view, issue) &&
  !isDeferred(view, parentOf(view, issue));

export const issueComputed: ComputedProperties = {
  Issue: {
    children: inverseOf(ISSUE, "parent"),
    dependents: computing((issue, view) => refsTo(dependentsOf(view, issue))),
    blockedBy: computing((issue, view) => refsTo(blockersOf(view, issue))),
    blocks: computing((issue, view) =>
      refsTo(
        dependentsOf(view, issue).filter((owner) =>
          blockersOf(view, owner).some(({ id }) => id.id === issue.id.id),
        ),
      ),
    ),
    blockedByCount: computing(
      (issue, view) =>
        new Set(blockersOf(view, issue).map(({ id }) => id.id)).size,
    ),
    isBlocked: computing((issue, view) => isBlocked(view, issue)),
    ready: computing((issue, view) => isReady(view, issue)),
    labels: inverseOf(LABEL, ANNOTATION_TARGET),
    comments: inverseOf(COMMENT, ANNOTATION_TARGET),
    createdBy: computing(creatorOf),
    updatedAt: computing(({ provenance }) => provenance?.committedAt),
  },
  Epic: {
    totalChildren: computing(({ id }, view) => childrenOf(view, id.id).length),
    closedChildren: computing(
      ({ id }, view) => childrenOf(view, id.id).filter(isClosed).length,
    ),
    closeable: computing(({ id }, view) =>
      childrenOf(view, id.id).every(isClosed),
    ),
  },
  Milestone: {
    closeable: computing((milestone, view) =>
      dependentsOf(view, milestone).every(isClosed),
    ),
  },
};
