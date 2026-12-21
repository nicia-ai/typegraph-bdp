import type {
  CallerProvenance,
  Inception,
  LiveResource,
  Metadata,
  Provenance,
  Resource,
  ResourceState,
} from "../contracts.ts";
import { isLive } from "../contracts.ts";
import { canonicalJson, toJson } from "../domain/json.ts";
import type { Catalog } from "../domain/packages/catalog.ts";
import { byId } from "../domain/sort.ts";
import { AppError } from "../errors.ts";
import { presenterOf, type SnapshotReader } from "./presenting.ts";

// What one transaction has read and staged. Nothing here reaches storage until
// the whole transaction is accepted, so a refusal simply drops it.

export type ScopeReader = SnapshotReader &
  Readonly<{
    // The head revision, a tombstone included.
    head: (id: string) => Promise<Resource | undefined>;
    // The owners whose stored bodies reference an identity.
    referrers: (id: string) => Promise<ReadonlyArray<string>>;
  }>;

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
  head: (id: string) => Promise<Resource | undefined>;
  referrers: (id: string) => Promise<ReadonlyArray<string>>;
  // Current resources in ID order, with what is staged in place.
  live: () => Promise<ReadonlyArray<LiveResource>>;
  // A resource as a read of this transaction shows it, computed properties
  // included.
  present: <R extends Resource>(resource: R) => Promise<R>;
  stage: (resource: Resource) => Promise<void>;
  staged: () => ReadonlyArray<StagedChange>;
}>;

export function openWorkspace(
  input: Readonly<{
    catalog: Catalog;
    facts: WriteFacts;
    reader: ScopeReader;
  }>,
): Workspace {
  const { catalog, facts, reader } = input;
  const priors = new Map<string, Resource | undefined>();
  const staged = new Map<string, Resource>();
  const prior = async (id: string): Promise<Resource | undefined> => {
    if (!priors.has(id)) priors.set(id, await reader.head(id));
    return priors.get(id);
  };
  // What storage holds cannot change under the transaction, so one read serves.
  let stored: ReadonlyArray<LiveResource> | undefined;
  const live = async (): Promise<ReadonlyArray<LiveResource>> => {
    stored ??= await reader.live();
    return [
      ...stored.filter(({ id }) => !staged.has(id.id)),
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
  const presenter = () =>
    presenterOf({ catalog, now: facts.at, reader: { live, origins } });
  let present = presenter();
  return {
    catalog,
    facts,
    present: async (resource) => {
      const shown = await present(resource);
      if (shown.ok) return shown.value;
      throw new AppError(
        "internal",
        `${resource.id.id} cannot be computed: ${shown.error.detail ?? shown.error.code}`,
      );
    },
    head: async (id) => staged.get(id) ?? (await prior(id)),
    referrers: async (id) => [
      ...new Set([...(await reader.referrers(id)), ...staged.keys()]),
    ],
    live,
    stage: async (resource) => {
      await prior(resource.id.id);
      staged.set(resource.id.id, resource);
      present = presenter();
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

// The next revision of an identity. A live one keeps its inception, and every
// one after the first keeps the time its identity was created.
export function nextRevision(
  input: Readonly<{
    id: string;
    prior: Resource | undefined;
    state: ResourceState | "retired";
    facts: WriteFacts;
    inception?: Inception;
    metadata?: Metadata;
  }>,
): Resource {
  const { id, prior, state, facts } = input;
  const inception =
    prior !== undefined && isLive(prior) ?
      (prior.provenance?.inception ?? "unknown")
    : (input.inception ?? (prior === undefined ? "create" : "revive"));
  const createdAt = prior === undefined ? facts.at : prior.createdAt;
  const envelope = {
    id: { id, rev: facts.mint() },
    provenance: provenanceOf({
      facts,
      inception:
        state === "retired" ?
          (prior?.provenance?.inception ?? "unknown")
        : inception,
      previous: prior?.id.rev,
      metadata: input.metadata,
    }),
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
