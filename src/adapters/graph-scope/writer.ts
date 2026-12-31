import { isTypeGraphError, type TypeGraphError } from "@nicia-ai/typegraph";
import { z } from "zod";

import {
  type Fault,
  isLive,
  type LiveResource,
  metadataSchema,
  type Resource,
  resourceRefSchema,
} from "../../contracts.ts";
import { localTarget } from "../../domain/references.ts";
import { err, ok, requireDefined, type Result } from "../../result.ts";
import { type Exposure, SOURCE, TARGET } from "./package.ts";
import type { GraphTransaction, NodeRef, Props } from "./port.ts";
import { type Layout, readRecord } from "./reader.ts";
import { edgeRecord, nodeRecord, type Place, placeOf } from "./records.ts";

// Writes one resource into the graph as it is staged, through TypeGraph's own
// collections, so its schemas, constraints and hooks decide what is stored.

const refuse = (code: Fault["code"], detail: string): Result<never, Fault> =>
  err({ code, detail });

const issuesSchema = z.object({
  issues: z.array(
    z.object({
      path: z.string(),
      message: z.string(),
      code: z.string().optional(),
    }),
  ),
});
const EXISTS = "ENTITY_ALREADY_EXISTS";

// The graph's refusal as BDP states it, or nothing for a fault.
function refusalOf(error: TypeGraphError): Fault | undefined {
  const { code, category } = error;
  switch (code) {
    case "VALIDATION_ERROR": {
      const { issues = [] } = issuesSchema.safeParse(error.details).data ?? {};
      return issues.some((issue) => issue.code === EXISTS) ?
          // The graph still holds a deleted edge under this key, which a refusal
          // does not tell.
          { code: "identity-taken" }
        : {
            code: "validation-failed",
            detail: issues
              .map(({ path, message }) => `body/${path}: ${message}`)
              .join("; "),
          };
    }
    case "RESTRICTED_DELETE":
      return {
        code: "referential-integrity",
        detail: "An edge of the graph still joins this node",
      };
    case "ENDPOINT_NOT_FOUND":
      return { code: "referential-integrity", detail: error.message };
    default:
      return category === "constraint" ?
          { code: "validation-failed", detail: error.message }
        : undefined;
  }
}

async function admitting<T>(run: () => Promise<T>): Promise<Result<T, Fault>> {
  try {
    return ok(await run());
  } catch (error) {
    const refusal = isTypeGraphError(error) ? refusalOf(error) : undefined;
    if (refusal === undefined) throw error;
    return err(refusal);
  }
}

export function storeIn(
  tx: GraphTransaction,
  input: Readonly<{
    layout: Layout;
    exposure: Exposure;
    // Every edge kind of the graph, exposed or not.
    edgeKinds: ReadonlyArray<string>;
  }>,
): (resource: Resource) => Promise<Result<Resource, Fault>> {
  const { layout, exposure, edgeKinds } = input;
  const { authority } = layout;
  const nodeKinds = new Set(exposure.nodes.map(({ kind }) => kind));

  async function keep(
    { kind, key }: Place,
    resource: LiveResource,
  ): Promise<Result<Resource, Fault>> {
    const props = metadataSchema.parse(resource.body);
    const current = await readRecord(tx, layout, resource.id.id);
    const row =
      nodeKinds.has(kind) ?
        await keepNode({ kind, key, props, current })
      : await keepEdge({ kind, key, props, current });
    if (!row.ok) return row;
    const type = { kind, authority };
    const { resource: stored } =
      nodeKinds.has(kind) ?
        nodeRecord(type, row.value)
      : edgeRecord(type, row.value);
    return ok(requireDefined(stored, "A stored record has no resource ID"));
  }

  type Kept = Place &
    Readonly<{ props: Props; current: LiveResource | undefined }>;

  // Naming a property the new body lacks as undefined removes it.
  const changesTo = (current: LiveResource, props: Props): Props => ({
    ...Object.fromEntries(
      Object.keys(metadataSchema.parse(current.body)).map((name) => [
        name,
        undefined,
      ]),
    ),
    ...props,
  });

  function keepNode({
    kind,
    key,
    props,
    current,
  }: Kept): Promise<Result<unknown, Fault>> {
    const nodes = requireDefined(tx.getNodeCollection(kind), kind);
    return admitting(() =>
      current === undefined ?
        nodes.create(props, { id: key })
      : nodes.update(key, changesTo(current, props)),
    );
  }

  async function keepEdge({
    kind,
    key,
    props,
    current,
  }: Kept): Promise<Result<unknown, Fault>> {
    const edges = requireDefined(tx.getEdgeCollection(kind), kind);
    const { [SOURCE]: source, [TARGET]: target, ...rest } = props;
    const from = nodeAt(source);
    const to = nodeAt(target);
    if (from === undefined || to === undefined)
      return refuse(
        "referential-integrity",
        `body/${from === undefined ? SOURCE : TARGET} names no node of this graph`,
      );
    if (current === undefined)
      return admitting(() => edges.create(from, to, rest, { id: key }));
    const {
      [SOURCE]: before,
      [TARGET]: after,
      ...kept
    } = metadataSchema.parse(current.body);
    if (!sameNode(from, nodeAt(before)) || !sameNode(to, nodeAt(after)))
      return refuse(
        "validation-failed",
        "An edge keeps its source and target; delete it and create another",
      );
    return admitting(() =>
      edges.update(key, changesTo({ ...current, body: kept }, rest)),
    );
  }

  // A managed link names an unpinned resource of this scope.
  function nodeAt(value: unknown): NodeRef | undefined {
    const reference = resourceRefSchema.safeParse(value);
    if (!reference.success || reference.data.rev !== undefined)
      return undefined;
    const place = placeOf(localTarget(reference.data) ?? "");
    return place === undefined || !nodeKinds.has(place.kind) ?
        undefined
      : { kind: place.kind, id: place.key };
  }

  // TypeGraph takes a deleted node's edges along unless its kind restricts, so
  // one this scope cannot show has to be dealt with first.
  async function remove({ kind, key }: Place): Promise<Result<unknown, Fault>> {
    if (!nodeKinds.has(kind))
      return admitting(() =>
        requireDefined(tx.getEdgeCollection(kind), kind).delete(key),
      );
    const node = { kind, id: key };
    for (const edgeKind of edgeKinds) {
      const edges = requireDefined(tx.getEdgeCollection(edgeKind), edgeKind);
      const joined = [
        ...(await edges.findFrom(node)),
        ...(await edges.findTo(node)),
      ].map((row) => edgeRecord({ kind: edgeKind, authority }, row));
      for (const { resource } of joined)
        if (
          resource === undefined ||
          (await readRecord(tx, layout, resource.id.id)) === undefined
        )
          return refuse(
            "referential-integrity",
            "An edge of the graph still joins this node",
          );
    }
    return admitting(() =>
      requireDefined(tx.getNodeCollection(kind), kind).delete(key),
    );
  }

  return async (resource) => {
    const { id } = resource.id;
    const place = placeOf(id);
    const { type } = resource;
    if (
      place?.kind !== type ||
      resource.authority !== authority ||
      !layout.groups.some(({ kind }) => kind === type)
    )
      return refuse(
        "validation-failed",
        `The graph keeps only its own kinds, each under its name; ${id} cannot be a ${type}`,
      );
    if (!isLive(resource)) {
      const removed = await remove(place);
      return removed.ok ? ok(resource) : removed;
    }
    return resource.metadata === undefined ?
        keep(place, resource)
      : refuse("validation-failed", "A graph record holds no metadata");
  };
}

const sameNode = (left: NodeRef, right: NodeRef | undefined): boolean =>
  left.kind === right?.kind && left.id === right.id;
