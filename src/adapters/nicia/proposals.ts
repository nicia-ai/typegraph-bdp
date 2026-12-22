import {
  type Fault,
  HTTP_STATUS,
  type LiveResource,
  resourceIdSchema,
} from "../../contracts.ts";
import { compareCodePoints } from "../../domain/compare.ts";
import { toJsonObject } from "../../domain/json.ts";
import { isUpstreamFault } from "../../errors.ts";
import { assertNever, err, ok, type Result } from "../../result.ts";
import {
  type BrainClient,
  read,
  refusalFault,
  refusalOf,
  unexpected,
} from "./client.ts";
import { PROPOSAL, PROPOSALS } from "./types.ts";
import {
  changeEnvelope,
  changesEnvelope,
  type Lifecycle,
  lifecycleEnvelope,
  type NiciaChange,
} from "./wire.ts";

// Proposals are the changes waiting in a Brain's review. Only a key with the
// review capability can read one, so to any other key there are none.

const CHANGES_PAGE = 250;
const READS_AT_ONCE = 8;

export type Decision =
  | Readonly<{ kind: "approve" }>
  | Readonly<{ kind: "reject"; reason: string }>
  | Readonly<{ kind: "apply" }>;

export type Proposals = Readonly<{
  find: (id: string) => Promise<LiveResource | undefined>;
  // Those after an ID, in ID order.
  after: (
    input: Readonly<{ after: string; limit: number }>,
  ) => Promise<ReadonlyArray<LiveResource>>;
  decide: (
    id: string,
    decision: Decision,
  ) => Promise<Result<LiveResource, Fault>>;
}>;

const isWaiting = ({ decision, application }: Lifecycle): boolean =>
  (decision === "pending" || decision === "approved") &&
  application !== "applied" &&
  application !== "cancelled";

const isHidden = ({ status }: Response): boolean =>
  status === HTTP_STATUS.NOT_FOUND || status === HTTP_STATUS.FORBIDDEN;

function proposalOf(
  { change }: NiciaChange,
  { decision, application, revision }: Lifecycle,
): LiveResource {
  const { id, records = [], consoleUrl: reviewUrl, ...rest } = change;
  return {
    id: { id: `${PROPOSALS}${id}` },
    ...PROPOSAL,
    body: toJsonObject({
      ...rest,
      decision,
      application,
      revision,
      records,
      reviewUrl,
    }),
  };
}

const changePath = (id: string): string =>
  `/changes/${encodeURIComponent(id.slice(PROPOSALS.length))}`;

export function proposalsOf({ send }: BrainClient): Proposals {
  // A change in whatever state it is in.
  const change = async (id: string) => {
    const response = await send({ method: "GET", path: changePath(id) });
    if (isHidden(response)) {
      await response.body?.cancel().catch(() => undefined);
      return undefined;
    }
    if (response.status !== HTTP_STATUS.OK)
      throw await unexpected(response, "Change");
    const { data } = await read(response, changeEnvelope, "Change");
    const { lifecycle } = data;
    return lifecycle === undefined ? undefined : (
        { lifecycle, proposal: proposalOf(data, lifecycle) }
      );
  };
  const find: Proposals["find"] = async (id) => {
    if (!id.startsWith(PROPOSALS)) return undefined;
    const found = await change(id);
    return found !== undefined && isWaiting(found.lifecycle) ?
        found.proposal
      : undefined;
  };
  const waitingIds = async (): Promise<ReadonlyArray<string>> => {
    const ids: string[] = [];
    let cursor: string | undefined;
    do {
      const response = await send({
        method: "GET",
        path: "/changes",
        query: {
          status: "staged",
          limit: String(CHANGES_PAGE),
          ...(cursor === undefined ? {} : { cursor }),
        },
      });
      if (response.status === HTTP_STATUS.FORBIDDEN) {
        await response.body?.cancel().catch(() => undefined);
        return [];
      }
      if (response.status !== HTTP_STATUS.OK)
        throw await unexpected(response, "Changes");
      const { data } = await read(response, changesEnvelope, "Changes");
      ids.push(...data.changes.map(({ id }) => `${PROPOSALS}${id}`));
      cursor = data.nextCursor;
    } while (cursor !== undefined);
    return ids;
  };
  return {
    find,
    async after({ after, limit }) {
      const ids = [...new Set(await waitingIds())]
        .filter((id) => compareCodePoints(id, after) > 0)
        .toSorted(compareCodePoints);
      const found: LiveResource[] = [];
      // One that was decided since it was listed is left out, so more follow.
      for (
        let start = 0;
        start < ids.length && found.length < limit;
        start += READS_AT_ONCE
      )
        for (const proposal of await Promise.all(
          ids.slice(start, start + READS_AT_ONCE).map(find),
        ))
          if (proposal !== undefined) found.push(proposal);
      return found.slice(0, limit);
    },
    async decide(id, decision) {
      if (!id.startsWith(PROPOSALS) || !resourceIdSchema.safeParse(id).success)
        return err({
          code: "resource-not-found",
          detail: `${id} is no proposal`,
        });
      const response = await send({
        method: "POST",
        path: `${changePath(id)}/lifecycle/${verbOf(decision)}`,
        body: decision.kind === "reject" ? { reason: decision.reason } : {},
      });
      if (response.status !== HTTP_STATUS.OK) {
        const refusal = await refusalOf(response);
        const { detail } = refusal;
        return err(
          refusalFault(refusal) ??
            (refusal.status === HTTP_STATUS.NOT_FOUND ?
              { code: "resource-not-found", detail }
            : { code: "precondition-failed", detail }),
        );
      }
      const { lifecycle } = (
        await read(response, lifecycleEnvelope, "Decision")
      ).data;
      if (decision.kind === "apply" && lifecycle.application !== "applied")
        return err({
          code: "precondition-failed",
          detail:
            lifecycle.blockedReason ??
            `The proposal was not applied: ${lifecycle.application}`,
        });
      return decided(() => change(id));
    },
  };
}

function verbOf({ kind }: Decision): string {
  switch (kind) {
    case "approve":
    case "reject":
      return kind;
    case "apply":
      return "publish";
    default:
      return assertNever(kind);
  }
}

// What a decision that took effect answers with, or that it cannot be shown.
async function decided(
  reread: () => Promise<Readonly<{ proposal: LiveResource }> | undefined>,
): Promise<Result<LiveResource, Fault>> {
  try {
    const found = await reread();
    if (found !== undefined) return ok(found.proposal);
  } catch (cause) {
    if (!isUpstreamFault(cause)) throw cause;
  }
  return err({
    code: "committed-result-unavailable",
    detail: "The decision was made, but the proposal could not be read back",
  });
}
