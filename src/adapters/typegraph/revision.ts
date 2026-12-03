import {
  type ChangeEvent,
  type Resource,
  type ResourceId,
  resourceSchema,
} from "../../contracts.ts";
import type { ResourcePlan } from "../../domain/resource-lifecycle.ts";
import { AppError } from "../../errors.ts";
import { revisionProps, type RevisionRow } from "../../graph.ts";
import { parseJsonWith } from "../../parsing.ts";
import { requireDefined } from "../../result.ts";
import type { WriteContext } from "../../store.ts";

export function resourceFrom(
  row: Pick<RevisionRow, "resourceId" | "representation">,
): Resource {
  const result = parseJsonWith(row.representation, resourceSchema);
  if (
    !result.ok ||
    result.value.id.id !== row.resourceId ||
    result.value.id.rev === undefined
  ) {
    throw new AppError("internal", "Invalid BDP revision in TypeGraph", {
      cause: result,
    });
  }
  return result.value;
}

export function eventFrom(row: RevisionRow): ChangeEvent {
  const resource = resourceFrom(row);
  const provenance = requireDefined(
    resource.provenance,
    "Revision provenance missing",
  );
  const change = {
    ordinal: row.ordinal,
    at: provenance.committedAt,
    transaction: row.transaction,
    ...(row.cause === undefined ? {} : { cause: row.cause }),
    subject: resource.id,
    subjectType: resource.type,
    ...(resource.authority === undefined ?
      {}
    : { subjectAuthority: resource.authority }),
  };
  if (resource.retired === true)
    return { ...change, kind: "deleted", provenance };
  if (provenance.previousRevision === undefined)
    return { ...change, kind: "created", representation: resource };
  return {
    ...change,
    kind: "updated",
    content: { kind: "full", representation: resource },
  };
}

export function makeRevision(
  input: Readonly<{
    plan: Extract<ResourcePlan, { kind: "write" | "retire" }>;
    id: ResourceId;
    prior: Resource | undefined;
    context: WriteContext;
    at: string;
    revision: string;
  }>,
): Resource {
  const { plan, id, prior, context, at, revision } = input;
  const state = plan.kind === "retire" ? plan.resource : plan.writable;
  const shared = {
    type: state.type,
    ...(state.authority === undefined ? {} : { authority: state.authority }),
    ...(state.metadata === undefined ? {} : { metadata: state.metadata }),
    id: { id, rev: revision },
    createdAt: prior?.createdAt ?? at,
    storageClass: "durable" as const,
    provenance: {
      principals: (context.provenance?.principals ?? []).map((principal) => ({
        ...principal,
        basis: "writer-supplied",
      })),
      inception: prior?.provenance?.inception ?? ("create" as const),
      committedAt: at,
      ...(prior?.id.rev === undefined ?
        {}
      : { previousRevision: prior.id.rev }),
      ...(context.provenance?.message === undefined ?
        {}
      : { message: context.provenance.message }),
      ...(context.provenance?.metadata === undefined ?
        {}
      : { metadata: context.provenance.metadata }),
    },
  };
  return resourceSchema.parse(
    plan.kind === "retire" ?
      { ...shared, body: null, retired: true }
    : { ...shared, body: plan.writable.body },
  );
}

export function parseRevisionRow(
  input: Readonly<{ kind: unknown; id: unknown; meta: unknown }>,
): RevisionRow {
  const { kind: _kind, id: _id, meta: _meta, ...row } = input;
  return revisionProps.parse(row);
}
