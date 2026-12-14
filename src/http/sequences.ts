import type { PageLimit, Resource, ResourceId } from "../contracts.ts";
import { defaultPageLimit, pageLimitSchema } from "../contracts.ts";
import { anchorFilter } from "../domain/authority.ts";
import { changesId, isIntrinsicId } from "../domain/intrinsic-lifecycle.ts";
import { isReservedId } from "../domain/resource-id.ts";
import type { ResourceProjection } from "../domain/selector.ts";
import type { SnapshotPage } from "../store.ts";
import {
  type Channel,
  channelDescriptor,
  channelId,
  channelProjection,
  offersPull,
  opensChannels,
  readChannel,
} from "./channels.ts";
import type { Exchange } from "./handler.ts";
import {
  intrinsicHistory,
  readFilter,
  readOpening,
  readPullControls,
  readSelector,
} from "./input.ts";
import type { Read } from "./read.ts";
import {
  serveChangePage,
  serveChannel,
  serveResourcePage,
} from "./representation.ts";
import { invalid, missing, problem, unsupported } from "./responses.ts";
import { localUrl } from "./route.ts";

// The primitives that return a sequence. `enumerate` and `revisions` answer a
// first window and open a channel holding the rest; `pull` reads a channel,
// either one they opened or the changefeed.

export async function handleEnumerate(exchange: Exchange): Promise<Response> {
  const { scope, url } = exchange;
  const { enumerate } = scope.service;
  if (enumerate === undefined) return unsupported("enumerate is unsupported");
  const opening = readOpening({
    url,
    operation: "enumerate",
    maxLimit: scope.maxListLimit,
  });
  if (!opening.ok) return opening.error;
  const projection = readSelector(url);
  if (!projection.ok) return projection.error;
  const requested = readFilter(url.searchParams.get("where"));
  if (!requested.ok) return requested.error;
  const where =
    requested.value === undefined ?
      undefined
    : anchorFilter(requested.value, scope.base.href);
  const result = await enumerate({
    limit: firstWindow(opening.value.limit),
    ...(where === undefined ? {} : { where }),
  });
  if (!result.ok) return problem(result.error);
  return serveOpening({
    page: result.value,
    limit: opening.value.limit,
    channel: {
      stream: "enumerate",
      ...(where === undefined ? {} : { where }),
      ...projected(projection.value),
      origin: result.value.origin,
    },
  });
}

export async function handleRevisions(
  exchange: Exchange,
  id: ResourceId,
): Promise<Response> {
  const { scope, url } = exchange;
  const { revisions } = scope.service;
  if (revisions === undefined) return unsupported("revisions is unsupported");
  const opening = readOpening({
    url,
    operation: "revisions",
    maxLimit: defaultPageLimit,
  });
  if (!opening.ok) return opening.error;
  const projection = readSelector(url);
  if (!projection.ok) return projection.error;
  const holder = scope.intrinsics.holderOf(id);
  if (holder.kind === "none") return missing();
  if (holder.kind === "handler" || isIntrinsicId(id)) return intrinsicHistory();
  const result = await revisions({
    id,
    limit: firstWindow(opening.value.limit),
  });
  if (!result.ok) return problem(result.error);
  return serveOpening({
    page: result.value,
    limit: opening.value.limit,
    channel: {
      stream: "revisions",
      id,
      ...projected(projection.value),
      origin: result.value.origin,
    },
  });
}

// A limit of 0 still reads one window, to open the channel at a snapshot.
const firstWindow = (limit: number): PageLimit =>
  pageLimitSchema.parse(Math.max(limit, 1));

const projected = (
  projection: ResourceProjection | undefined,
): Readonly<{ projection?: ResourceProjection }> =>
  projection === undefined ?
    {}
  : {
      projection: {
        ...(projection.include === undefined ?
          {}
        : { include: projection.include }),
        ...(projection.omit === undefined ? {} : { omit: projection.omit }),
      },
    };

// The first answer names a channel holding every item when more remain, or
// when `limit` is 0 and it carries none. Each request opens its own channel,
// so no cache may keep the answer.
function serveOpening(
  input: Readonly<{
    page: SnapshotPage<Resource>;
    limit: number;
    channel: Channel;
  }>,
): Response {
  const { page, limit, channel } = input;
  const window =
    limit === 0 ? { items: [], channel: channelId(channel) }
    : page.cursor === undefined ? { items: page.items }
    : { items: page.items, cursor: page.cursor, channel: channelId(channel) };
  const response = serveResourcePage(window, channelProjection(channel));
  response.headers.set("Cache-Control", "no-store");
  return response;
}

export function handleChannel(exchange: Exchange, token: string): Response {
  const { scope, request, url } = exchange;
  const channel = readChannel(token);
  if (channel === undefined || !opensChannels(scope.service, channel))
    return missing();
  const projection = readSelector(url);
  if (!projection.ok) return projection.error;
  return serveChannel(
    channelDescriptor({
      channel,
      serviceDesc: localUrl(scope.base, "bdp/openapi"),
    }),
    request,
    projection.value,
  );
}

// `GET /{channel}/-/pull` of a channel an enumeration or a history opened. A
// pull with no cursor starts at the channel's first item, and its last window
// carries no cursor.
export async function handleChannelPull(
  exchange: Exchange,
  read: Extract<Read, { kind: "channel-pull" }>,
): Promise<Response> {
  const { scope, url } = exchange;
  const channel = readChannel(read.token);
  if (channel === undefined) return missing();
  if (read.transport !== "page")
    return invalid("Only the page transport is offered");
  const controls = readPullControls({ url, maxLimit: defaultPageLimit });
  if (!controls.ok) return controls.error;
  const { after = channel.origin, from, limit } = controls.value;
  if (from !== undefined) return invalid("from applies only to the changefeed");
  const { enumerate, revisions } = scope.service;
  const result =
    channel.stream === "enumerate" ?
      await enumerate?.({
        after,
        limit,
        ...(channel.where === undefined ? {} : { where: channel.where }),
      })
    : await revisions?.({ id: channel.id, after, limit });
  if (result === undefined) return missing();
  if (!result.ok) return problem(result.error);
  const { items, cursor } = result.value;
  return serveResourcePage(
    cursor === undefined ? { items } : { items, cursor },
    channelProjection(channel),
  );
}

// `GET /{channel}/-/pull` of a stored resource. Only the changefeed is
// pullable; any other existing resource refuses the pull, and an absent one is
// not found.
export async function handlePull(
  exchange: Exchange,
  read: Extract<Read, { kind: "pull" }>,
): Promise<Response> {
  const { scope, url } = exchange;
  const { pull } = scope.service;
  if (!offersPull(scope.service)) return unsupported("pull is unsupported");
  if (read.id !== changesId || pull === undefined) {
    if (isReservedId(read.id)) return missing();
    const target = await scope.service.get({ id: read.id });
    return target.ok ?
        problem({ code: "channel-not-pullable" })
      : problem(target.error);
  }
  if (read.transport !== "page")
    return invalid("Only the page transport is offered");
  const controls = readPullControls({ url, maxLimit: defaultPageLimit });
  if (!controls.ok) return controls.error;
  const { after, from = 0, limit } = controls.value;
  const result = await pull({
    start:
      after === undefined ?
        { kind: "ordinal", from }
      : { kind: "cursor", after },
    limit,
  });
  return result.ok ? serveChangePage(result.value) : problem(result.error);
}
