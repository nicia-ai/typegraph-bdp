import {
  type LiveResource,
  type ResourceRef,
  resourceRefSchema,
} from "../../contracts.ts";
import {
  type ComputedView,
  isInstance,
  ownersOf,
} from "../../domain/computed.ts";
import { isJsonArray, memberOf } from "../../domain/json.ts";
import { localTarget } from "../../domain/references.ts";
import { CONSTRAINT, MEMORY } from "./types.ts";

// The links between memories, each read from the one side that stores it.

export const SUCCESSOR = "supersededBy";
export const REFERENCES = "references";
export const EXTERNAL_SOURCES = "externalSources";
export const SUBJECT_TO = "subjectTo";
export const REQUIREMENTS = "requirements";
export const PARENT = "subrequirementOf";

// The references a property holds, whether it is one or a set of them.
export function referencesIn(
  { body }: Pick<LiveResource, "body">,
  property: string,
): ReadonlyArray<ResourceRef> {
  const value = memberOf(body, property);
  return (isJsonArray(value) ? value : [value]).flatMap((item) => {
    const reference = resourceRefSchema.safeParse(item);
    return reference.success ? [reference.data] : [];
  });
}

// The live local resources a property names. A citation may outlive what it
// cites, and then names nothing.
export const targetsOf = (
  view: ComputedView,
  resource: LiveResource,
  property: string,
): ReadonlyArray<LiveResource> =>
  referencesIn(resource, property).flatMap((reference) => {
    const target = view.resource(localTarget(reference) ?? "");
    return target === undefined ? [] : [target];
  });

export type Step = (resource: LiveResource) => ReadonlyArray<LiveResource>;

export const successorsIn =
  (view: ComputedView): Step =>
  (memory) =>
    targetsOf(view, memory, SUCCESSOR);

export const predecessorsIn =
  (view: ComputedView): Step =>
  ({ id }) =>
    ownersOf({ view, id: id.id, type: MEMORY, property: SUCCESSOR });

export const parentsIn =
  (view: ComputedView): Step =>
  (constraint) =>
    targetsOf(view, constraint, PARENT);

export const childrenIn =
  (view: ComputedView): Step =>
  ({ id }) =>
    ownersOf({ view, id: id.id, type: CONSTRAINT, property: PARENT });

export const requirementsIn =
  (view: ComputedView): Step =>
  (constraint) => [
    ...targetsOf(view, constraint, REQUIREMENTS),
    ...childrenIn(view)(constraint),
  ];

export const requirersIn =
  (view: ComputedView): Step =>
  (constraint) => [
    ...ownersOf({
      view,
      id: constraint.id.id,
      type: CONSTRAINT,
      property: REQUIREMENTS,
    }),
    ...parentsIn(view)(constraint),
  ];

export const subjectsIn =
  (view: ComputedView): Step =>
  ({ id }) =>
    ownersOf({ view, id: id.id, type: MEMORY, property: SUBJECT_TO });

// A memory stores the references it makes and those that beads of other types
// make to it.
export const referencesFrom =
  (view: ComputedView): Step =>
  (resource) => [
    ...(isInstance(view, resource, MEMORY) ?
      targetsOf(view, resource, REFERENCES)
    : []),
    ...ownersOf({
      view,
      id: resource.id.id,
      type: MEMORY,
      property: EXTERNAL_SOURCES,
    }),
  ];

export const referrersTo =
  (view: ComputedView): Step =>
  (resource) => [
    ...ownersOf({
      view,
      id: resource.id.id,
      type: MEMORY,
      property: REFERENCES,
    }),
    ...(isInstance(view, resource, MEMORY) ?
      targetsOf(view, resource, EXTERNAL_SOURCES)
    : []),
  ];
