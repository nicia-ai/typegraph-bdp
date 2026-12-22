import type { LiveResource } from "../../contracts.ts";
import {
  type ComputedView,
  isInstance,
  ownersOf,
} from "../../domain/computed.ts";
import { memberOf } from "../../domain/json.ts";
import type {
  Invariant,
  PackageExtension,
  RetiresWith,
} from "../../domain/packages/extension.ts";
import { ANNOTATION_TARGET, COMMENT, LABEL } from "./types.ts";

// What labels and comments keep true on every write path, imports included.

const IN_REPLY_TO = "inReplyTo";

export const targetOf = ({ body }: LiveResource): string | undefined => {
  const id = memberOf(memberOf(body, ANNOTATION_TARGET), "id");
  return typeof id === "string" ? id : undefined;
};

export const nameOf = ({ body }: LiveResource): string | undefined => {
  const name = memberOf(body, "name");
  return typeof name === "string" ? name : undefined;
};

export const labelsOn = (
  view: ComputedView,
  target: string,
): ReadonlyArray<LiveResource> =>
  ownersOf({ view, id: target, type: LABEL, property: ANNOTATION_TARGET });

// The conflicting label is not named, since a caller may not see it.
const uniqueLabel: Invariant = (label, view) => {
  const target = targetOf(label);
  const taken =
    target !== undefined &&
    labelsOn(view, target).some(
      (other) => other.id.id !== label.id.id && nameOf(other) === nameOf(label),
    );
  return taken ?
      {
        code: "referential-integrity",
        detail: "The target already carries a label of this name",
      }
    : undefined;
};

// A reply may outlive its parent, and until then stands on the same target.
const sharedTarget: Invariant = (comment, view) => {
  const parentId = memberOf(memberOf(comment.body, IN_REPLY_TO), "id");
  const parent =
    typeof parentId === "string" ? view.resource(parentId) : undefined;
  const thread = [
    ...(parent !== undefined && isInstance(view, parent, COMMENT) ?
      [parent]
    : []),
    ...ownersOf({
      view,
      id: comment.id.id,
      type: COMMENT,
      property: IN_REPLY_TO,
    }),
  ];
  return thread.every((other) => targetOf(other) === targetOf(comment)) ?
      undefined
    : {
        code: "validation-failed",
        detail: "A reply and its parent must be on the same target",
      };
};

const withTarget: RetiresWith = ({ property }) =>
  property === ANNOTATION_TARGET;

export const annotationRules: PackageExtension = {
  invariants: { Label: uniqueLabel, Comment: sharedTarget },
  retiresWith: { Label: withTarget, Comment: withTarget },
};
