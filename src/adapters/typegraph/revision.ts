import {
  type ChangeEvent,
  type Resource,
  type ResourceId,
  resourceSchema,
} from "../../contracts.ts";
import type { ResourcePlan } from "../../domain/resource-lifecycle.ts";
import { writableDocument } from "../../domain/resource-value.ts";
import { AppError } from "../../errors.ts";
import {
  type GraphTransaction,
  nodeProps,
  revisionProps,
  type RevisionRow,
  type StoredNode,
} from "../../graph.ts";
import { parseJsonWith } from "../../parsing.ts";
import { requireDefined } from "../../result.ts";
import type { WriteContext } from "../../store.ts";

// Every revision the store keeps names its rev.
export type StoredRevision = Resource &
  Readonly<{ id: Readonly<{ id: string; rev: string }> }>;

function isStoredRevision(resource: Resource): resource is StoredRevision {
  return resource.id.rev !== undefined;
}

// The representation a durable or intrinsic revision row stores.
export function resourceFrom(
  row: Pick<RevisionRow, "resourceId" | "representation">,
): StoredRevision {
  const result = parseJsonWith(row.representation, resourceSchema);
  if (
    !result.ok ||
    result.value.id.id !== row.resourceId ||
    !isStoredRevision(result.value)
  ) {
    throw new AppError("internal", "Invalid BDP revision in TypeGraph", {
      cause: result,
    });
  }
  return result.value;
}

export function revisionOf(node: StoredNode): StoredRevision {
  return resourceFrom(nodeProps(revisionProps, node));
}

// The latest revision of an identity at or before a cut, in either revision log.
export async function latestRevisionNode(
  tx: GraphTransaction,
  input: Readonly<{
    kind: "BdpRevision" | "BdpIntrinsicRevision";
    id: ResourceId;
    cut: number;
  }>,
): Promise<StoredNode | undefined> {
  const { kind, id, cut } = input;
  const [node] = await tx
    .query()
    .from(kind, "r")
    .whereNode("r", (r) => r.resourceId.eq(id))
    .whereNode("r", (r) => r.ordinal.lte(cut))
    .orderBy("r", "ordinal", "desc")
    .limit(1)
    .select(({ r }) => r)
    .execute();
  return node;
}

export async function currentAt(
  tx: GraphTransaction,
  input: Readonly<{ id: ResourceId; cut?: number }>,
): Promise<StoredRevision | undefined> {
  const { id, cut = Number.MAX_SAFE_INTEGER } = input;
  const node = await latestRevisionNode(tx, { kind: "BdpRevision", id, cut });
  return node === undefined ? undefined : revisionOf(node);
}

// The representation a write stores: the planned state with the identity,
// revision, and provenance the store assigns.
export function revisionRepresentation(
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
  return resourceSchema.parse({
    ...writableDocument(plan.kind === "retire" ? plan.resource : plan.writable),
    id: { id, rev: revision },
    createdAt: prior?.createdAt ?? at,
    storageClass: "durable",
    provenance: {
      principals: (context.provenance?.principals ?? []).map((principal) => ({
        ...principal,
        basis: "writer-supplied",
      })),
      inception: prior?.provenance?.inception ?? "create",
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
    ...(plan.kind === "retire" ? { body: null, retired: true } : {}),
  });
}

// The changefeed is the durable revision log read in ordinal order: each
// revision row is the change event at its ordinal, so a commit appends its
// event by appending its revision. Intrinsic revisions never enter the feed.
export function changeEventOf(node: StoredNode): ChangeEvent {
  const row = nodeProps(revisionProps, node);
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
