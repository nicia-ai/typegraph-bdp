import { z } from "zod";

import {
  type ChannelDescriptor,
  filterSchema,
  pageCursorSchema,
  resourceIdSchema,
  selectorSchema,
} from "../contracts.ts";
import { CORE_AUTHORITY } from "../domain/authority.ts";
import type { ResourceProjection } from "../domain/selector.ts";
import { parseJsonWith } from "../parsing.ts";
import type { ScopeModel } from "./handler.ts";

// `enumerate` and `revisions` each open a finite, ephemeral channel holding
// every item from the first. The channel's id carries what the opening request
// sent once, its selection and projection, and the store's cursor at the first
// item of its snapshot. It is stateless, so it is never retired, and the
// store's own cursors detect a token whose selection was altered.
export const CHANNEL_ROOT = "sys/enumerations";

const tokenPattern = /^[\w-]+$/u;

const channelSchema = z.discriminatedUnion("stream", [
  z
    .strictObject({
      stream: z.literal("enumerate"),
      where: filterSchema.optional(),
      projection: selectorSchema.optional(),
      origin: pageCursorSchema,
    })
    .readonly(),
  z
    .strictObject({
      stream: z.literal("revisions"),
      id: resourceIdSchema,
      projection: selectorSchema.optional(),
      origin: pageCursorSchema,
    })
    .readonly(),
]);
export type Channel = z.infer<typeof channelSchema>;

export function channelId(channel: Channel): string {
  const token = Buffer.from(JSON.stringify(channel)).toString("base64url");
  return `${CHANNEL_ROOT}/${token}`;
}

// The channel a token names, or nothing when no channel was ever opened under it.
export function readChannel(token: string): Channel | undefined {
  if (!tokenPattern.test(token)) return undefined;
  const parsed = parseJsonWith(
    Buffer.from(token, "base64url").toString("utf8"),
    channelSchema,
  );
  return parsed.ok ? parsed.value : undefined;
}

export const channelProjection = (
  channel: Channel,
): ResourceProjection | undefined =>
  channel.projection === undefined ?
    undefined
  : { include: channel.projection.include, omit: channel.projection.omit };

// The channel's descriptor, which `show` of its id answers. Its items are
// described in the service description at `serviceDesc`.
export function channelDescriptor(
  input: Readonly<{ channel: Channel; serviceDesc: string }>,
): ChannelDescriptor {
  const { channel, serviceDesc } = input;
  return {
    id: { id: channelId(channel) },
    type: "channel",
    authority: CORE_AUTHORITY,
    storageClass: "ephemeral",
    body: {
      packageAuthority: CORE_AUTHORITY,
      memberName: channel.stream,
      direction: "source",
      pullSchema: {
        kind: "json-type",
        jsonSchema: { kind: "url", url: serviceDesc },
        id:
          channel.projection === undefined ?
            "#/components/schemas/Resource"
          : "#/components/schemas/ProjectedResource",
      },
      retention: "forever",
      cardinality: "single",
      finite: true,
    },
  };
}

type Service = ScopeModel["service"];

// A channel exists only where the scope offers the read that opens it.
export const opensChannels = (service: Service, channel: Channel): boolean =>
  (channel.stream === "enumerate" ? service.enumerate : service.revisions) !==
  undefined;

// A scope offers `pull` on its changefeed and on every channel its
// enumerations and histories open, even when it has no changefeed.
export const offersPull = (service: Service): boolean =>
  service.pull !== undefined ||
  service.enumerate !== undefined ||
  service.revisions !== undefined;
