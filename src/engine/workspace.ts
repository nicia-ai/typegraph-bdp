import type {
  CallerProvenance,
  Fault,
  Inception,
  JsonValue,
  LiveResource,
  Metadata,
  Provenance,
  Resource,
  ResourceState,
} from "../contracts.ts";
import { isLive } from "../contracts.ts";
import type { TypeRef } from "../contracts/model.ts";
import { canonicalJson, toJson } from "../domain/json.ts";
import type { Catalog } from "../domain/packages/catalog.ts";
import { byId } from "../domain/sort.ts";
import { ok, type Result } from "../result.ts";
import {
  type Presenter,
  presenterOf,
  type SnapshotReader,
  type TypeKeys,
  type Viewer,
  viewerOf,
} from "./presenting.ts";

// What one transaction has read and staged.

export type RevisionModel = "versioned" | "unversioned";

export type ScopeReader = SnapshotReader &
  Readonly<{
    // The head revision, a tombstone included.
    head: (id: string) => Promise<Resource | undefined>;
    // The owners whose stored bodies reference an identity.
    referrers: (id: string) => Promise<ReadonlyArray<string>>;
  }>;

// How a scope keeps what a transaction stages.
export type ScopeModel = Readonly<{
  revisionModel: RevisionModel;
  // Writes each change inside the transaction as it is staged and answers with
  // the resource as stored, or why the store refuses it. Without one a change
  // waits for the whole transaction to be accepted, so a refusal drops it.
  store?: (resource: Resource) => Promise<Result<Resource, Fault>>;
  // Hands a change to whoever reviews this scope instead of making it, and
  // answers with what now waits for them.
  propose?: (resource: Resource) => Promise<Result<JsonValue, Fault>>;
  // The prefix an identity of this type is allocated under when its creator
  // names none.
  prefixFor?: (type: TypeRef) => string | undefined;
}>;

export const VERSIONED: ScopeModel = { revisionModel: "versioned" };

export type StagedChange = Readonly<{
  change: "created" | "updated" | "deleted";
  resource: Resource;
}>;

export type WriteFacts = Readonly<{
  at: string;
  provenance: CallerProvenance | undefined;
  mint: () => string;
}>;

export type Workspace = Readonly<{
  catalog: Catalog;
  facts: WriteFacts;
  model: ScopeModel;
  // The current resource, or the tombstone of a permanent identity.
  head: (id: string) => Promise<Resource | undefined>;
  referrers: (id: string) => Promise<ReadonlyArray<string>>;
  // Current resources in ID order, with what is staged in place: all of them,
  // or at least those of the named types.
  live: (types?: TypeKeys) => Promise<ReadonlyArray<LiveResource>>;
  // A resource as a read of this transaction shows it, computed properties
  // included. What is staged has had no graph check, which can fault it.
  present: Presenter;
  // Current resources and what refers to them, with what is staged in place.
  view: Viewer;
  // Answers with the resource as this scope holds it.
  stage: (resource: Resource) => Promise<Result<Resource, Fault>>;
  staged: () => ReadonlyArray<StagedChange>;
}>;

export function openWorkspace(
  input: Readonly<{
    catalog: Catalog;
    facts: WriteFacts;
    model: ScopeModel;
    reader: ScopeReader;
  }>,
): Workspace {
  const { catalog, facts, model, reader } = input;
  const priors = new Map<string, Resource | undefined>();
  const staged = new Map<string, Resource>();
  const prior = async (id: string): Promise<Resource | undefined> => {
    if (!priors.has(id)) priors.set(id, await reader.head(id));
    return priors.get(id);
  };
  // Only this transaction can change what storage holds, and what it stages
  // covers what was read before, so one read serves.
  let stored: ReadonlyArray<LiveResource> | undefined;
  const live: Workspace["live"] = async (types) => {
    if (types === undefined) stored ??= await reader.live();
    return [
      ...(stored ?? (await reader.live(types))).filter(
        ({ id }) => !staged.has(id.id),
      ),
      ...[...staged.values()].filter(isLive),
    ].toSorted(byId);
  };
  // Identities this transaction creates follow every stored one.
  const origins: SnapshotReader["origins"] = async () => {
    const known = new Map(await reader.origins());
    const last = Number.MAX_SAFE_INTEGER - staged.size;
    for (const [index, [id, { provenance }]] of [...staged].entries())
      if (!known.has(id))
        known.set(id, {
          order: last + index,
          provenance: () => provenance,
        });
    return known;
  };
  const viewer = () =>
    viewerOf({ catalog, now: facts.at, reader: { live, origins } });
  let view = viewer();
  return {
    catalog,
    facts,
    model,
    present: presenterOf(catalog, () => view()),
    view: () => view(),
    head: async (id) => {
      const found = staged.get(id) ?? (await prior(id));
      // A reusable identity that was deleted is simply free again.
      return (
          found === undefined ||
            isLive(found) ||
            model.revisionModel === "versioned"
        ) ?
          found
        : undefined;
    },
    referrers: async (id) => [
      ...new Set([...(await reader.referrers(id)), ...staged.keys()]),
    ],
    live,
    stage: async (resource) => {
      await prior(resource.id.id);
      const kept = (await model.store?.(resource)) ?? ok(resource);
      if (!kept.ok) return kept;
      staged.set(resource.id.id, kept.value);
      view = viewer();
      return kept;
    },
    staged: () =>
      [...staged].flatMap(([id, resource]): ReadonlyArray<StagedChange> => {
        const before = priors.get(id);
        if (!isLive(resource))
          return before === undefined ? [] : [{ change: "deleted", resource }];
        return [
          {
            change:
              before === undefined || !isLive(before) ? "created" : "updated",
            resource,
          },
        ];
      }),
  };
}

// Attribution the caller asserted, marked as no more than that.
const CALLER_BASIS = "writer-supplied";

function provenanceOf(
  input: Readonly<{
    facts: WriteFacts;
    inception: Inception;
    previous: string | undefined;
    metadata?: Metadata | undefined;
  }>,
): Provenance {
  const { facts, inception, previous, metadata } = input;
  const {
    principals = [],
    message,
    metadata: supplied,
  } = facts.provenance ?? {};
  const recorded =
    supplied === undefined && metadata === undefined ?
      undefined
    : { ...supplied, ...metadata };
  return {
    principals: principals.map((principal) => ({
      ...principal,
      basis: CALLER_BASIS,
    })),
    inception,
    committedAt: facts.at,
    ...(previous === undefined ? {} : { previousRevision: previous }),
    ...(message === undefined ? {} : { message }),
    ...(recorded === undefined ? {} : { metadata: recorded }),
  };
}

type Transition = Readonly<{
  id: string;
  prior: Resource | undefined;
  state: ResourceState | "retired";
  inception?: Inception;
  metadata?: Metadata;
}>;

// The revision a versioned scope mints, and the commit facts it records. An
// unversioned scope has neither.
function revisionOf(
  { facts, model }: Workspace,
  { id, prior, state, inception, metadata }: Transition,
): Pick<Resource, "id" | "provenance"> {
  if (model.revisionModel === "unversioned") return { id: { id } };
  const known = prior?.provenance?.inception ?? "unknown";
  return {
    id: { id, rev: facts.mint() },
    provenance: provenanceOf({
      facts,
      inception:
        state === "retired" || (prior !== undefined && isLive(prior)) ?
          known
        : (inception ?? (prior === undefined ? "create" : "revive")),
      previous: prior?.id.rev,
      metadata,
    }),
  };
}

// The next state of an identity. A live one keeps its inception, and every one
// after the first keeps the time its identity was created.
export function nextState(
  workspace: Workspace,
  transition: Transition,
): Resource {
  const { prior, state } = transition;
  const createdAt = prior === undefined ? workspace.facts.at : prior.createdAt;
  const envelope = {
    ...revisionOf(workspace, transition),
    ...(createdAt === undefined ? {} : { createdAt }),
    storageClass: "durable" as const,
  };
  if (state === "retired")
    return {
      ...envelope,
      type: prior?.type ?? "",
      ...(prior?.authority === undefined ? {} : { authority: prior.authority }),
      body: null,
      retired: true,
    };
  return {
    ...envelope,
    type: state.type,
    ...(state.authority === undefined ? {} : { authority: state.authority }),
    body: state.body,
    ...(state.metadata === undefined ? {} : { metadata: state.metadata }),
  };
}

// The editable state alone, so equal states compare equal whatever revision
// carries them. Empty metadata is a value of its own.
export const stateKey = ({
  type,
  authority,
  body,
  metadata,
}: ResourceState): string =>
  canonicalJson(toJson({ type, authority, body, metadata }) ?? null);
