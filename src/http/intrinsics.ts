import type { PageLimit, Resource, ResourceId } from "../contracts.ts";
import { resourceSchema } from "../contracts.ts";
import {
  capabilitiesId,
  changesId,
  intrinsicDescriptors,
} from "../domain/intrinsic-lifecycle.ts";
import { isReservedId } from "../domain/resource-id.ts";
import type { ScopeModel } from "./handler.ts";
import { localUrl } from "./route.ts";

// Every condition the filter vocabulary names, spelled as its wire `kind`.
const listConditions = ["compare", "has", "missing", "is-type"] as const;

type RevisionModel = "versioned" | "unversioned";

// Who answers a read of an identity: the store, this handler from the
// descriptors it built, or nobody, for a reserved identity no intrinsic holds.
type IntrinsicHolder =
  | Readonly<{ kind: "store" }>
  | Readonly<{ kind: "handler"; resource: Resource }>
  | Readonly<{ kind: "none" }>;

export type Intrinsics = Readonly<{
  holderOf: (id: ResourceId) => IntrinsicHolder;
}>;

const store: IntrinsicHolder = { kind: "store" };
const none: IntrinsicHolder = { kind: "none" };

// Builds the scope's `sys/capabilities` and, when it offers pull, `sys/changes`
// descriptors. A store that accepts them is configured with them and keeps them
// and their history; otherwise this handler answers for them from memory.
export async function openIntrinsics(
  input: Readonly<{ scope: ScopeModel; base: URL; maxListLimit: PageLimit }>,
): Promise<Intrinsics> {
  const { scope, base, maxListLimit } = input;
  const model = scope.revisionModel ?? "versioned";
  const capabilities = await intrinsic({
    id: capabilitiesId,
    type: "capabilities",
    model,
    body: capabilitiesBody({ scope, model, maxListLimit }),
  });
  const changes =
    scope.service.pull === undefined ?
      undefined
    : await intrinsic({
        id: changesId,
        type: "channel",
        model,
        body: channelBody(base),
      });
  const configure = scope.service.configureIntrinsics;
  if (configure !== undefined) {
    await configure(intrinsicDescriptors({ capabilities, changes }));
    return {
      holderOf: (id) =>
        isReservedId(id) && id !== capabilitiesId && id !== changesId ?
          none
        : store,
    };
  }
  return {
    holderOf: (id) =>
      !isReservedId(id) ? store
      : id === capabilitiesId ? { kind: "handler", resource: capabilities }
      : id === changesId && changes !== undefined ?
        { kind: "handler", resource: changes }
      : none,
  };
}

function capabilitiesBody(
  input: Readonly<{
    scope: ScopeModel;
    model: RevisionModel;
    maxListLimit: PageLimit;
  }>,
) {
  const { scope, model, maxListLimit } = input;
  const { service } = scope;
  const guards = { ifRevision: model === "versioned", precondition: true };
  return {
    core: {
      get: { selector: true },
      ...(service.list === undefined ?
        {}
      : {
          list: {
            conditions: listConditions,
            selector: true,
            sort: false,
            compactFilter: false,
            maxLimit: maxListLimit,
          },
        }),
      ...(service.pull === undefined ?
        {}
      : { pull: { sse: false, jsonl: false, filter: false, selector: false } }),
      ...(service.create === undefined ?
        {}
      : {
          create: {
            serverAllocatesId: true,
            clientProposedId: true,
            idempotencyKey: true,
          },
        }),
      ...(service.put === undefined ?
        {}
      : { put: { ...guards, ifAbsent: true } }),
      ...(service.patch === undefined ? {} : { patch: guards }),
      ...(service.delete === undefined ?
        {}
      : { delete: { ...guards, dryRun: true } }),
      ...(service.revisions === undefined ?
        {}
      : { revisions: { selector: true } }),
    },
    scope: {
      storageClasses: ["durable"],
      revisionModel: model,
      idModel: scope.idModel ?? "permanent",
    },
  } as const;
}

// The changefeed is a Core channel member. Core names no member for it, so it
// takes the path it is served at. Its events are the ChangeEvent schema in the
// service description this scope serves.
function channelBody(base: URL) {
  return {
    memberName: changesId,
    direction: "source",
    pullSchema: {
      kind: "json-type",
      jsonSchema: { kind: "url", url: localUrl(base, "bdp/openapi") },
      id: "#/components/schemas/ChangeEvent",
    },
    retention: "forever",
    cardinality: "broadcast",
  } as const;
}

// A versioned scope's intrinsic carries a revision digesting its content.
async function intrinsic(
  input: Readonly<{
    id: string;
    type: string;
    body: object;
    model: RevisionModel;
  }>,
): Promise<Resource> {
  const { id, type, body, model } = input;
  const rev =
    model === "unversioned" ?
      {}
    : { rev: await contentDigest(JSON.stringify({ id, type, body })) };
  return resourceSchema.parse({
    id: { id, ...rev },
    type,
    body,
    storageClass: "intrinsic",
  });
}

async function contentDigest(text: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}
