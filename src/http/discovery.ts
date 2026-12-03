import { z } from "zod";

import type { Resource } from "../contracts.ts";
import { LIMITS, resourceSchema } from "../contracts.ts";
import { AppError, type FaultReporter } from "../errors.ts";
import type { BdpStore } from "../store.ts";
import { localUrl } from "./route.ts";

const version = "0.2.3";
const revision = "38eedfb480ca6268894c121dc9281f521091e6f8";
export const capabilitiesId = "sys/capabilities";
export const changesId = "sys/changes";
export const baseConditions = ["compare", "has", "missing", "is-type"] as const;
type ListCondition = (typeof baseConditions)[number];
type Service = Pick<BdpStore, "get"> & Partial<BdpStore>;
type RevisionModel = "versioned" | "unversioned";

type ScopeModel =
  | Readonly<{ revisionModel?: "versioned"; idModel?: "permanent" }>
  | Readonly<{
      revisionModel: "unversioned";
      idModel?: "permanent" | "reusable";
    }>;

export type BdpHandlerOptions = Readonly<{
  service: Service;
  baseUrl: string | URL;
  openapi: string;
  storageClasses?: ReadonlyArray<"durable" | "ephemeral">;
  listConditions?: ReadonlyArray<ListCondition>;
  maxListLimit?: number;
  mintCause?: () => string;
  reportFault?: FaultReporter;
  authorize?: (
    request: Request,
  ) => Response | undefined | Promise<Response | undefined>;
}> &
  ScopeModel;

export const scopeUrlSchema = z
  .url()
  .transform((value) => new URL(value))
  .refine(
    (url) =>
      (url.protocol === "http:" || url.protocol === "https:") &&
      url.href === url.origin + url.pathname,
    "Expected an HTTP URL without credentials, query, or fragment",
  )
  .transform((url) => {
    if (!url.pathname.endsWith("/")) url.pathname += "/";
    return url;
  });

function scopeCapabilities(options: BdpHandlerOptions, scope: RevisionModel) {
  const {
    service,
    storageClasses = ["durable"],
    listConditions = baseConditions,
    maxListLimit = LIMITS.pageMaximum,
  } = options;
  if (
    !Number.isSafeInteger(maxListLimit) ||
    maxListLimit < 1 ||
    maxListLimit > LIMITS.pageMaximum
  ) {
    throw new AppError(
      "validation",
      "maxListLimit must be between 1 and " + String(LIMITS.pageMaximum),
    );
  }
  const guards = { ifRevision: scope === "versioned", precondition: true };
  const idModel = options.idModel ?? "permanent";
  if (scope === "versioned" && idModel === "reusable") {
    throw new AppError(
      "validation",
      "A versioned scope requires permanent IDs",
    );
  }
  return {
    core: {
      get: { selector: true },
      ...(service.list === undefined ?
        {}
      : {
          list: {
            conditions: listConditions.map((kind) =>
              kind === "is-type" ? "isType" : kind,
            ),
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
      ...(service.revisions === undefined || scope === "unversioned" ?
        {}
      : { revisions: { selector: true } }),
    },
    scope: { storageClasses, revisionModel: scope, idModel },
  } as const;
}

async function intrinsic(input: {
  id: string;
  type: string;
  body: object;
  model: RevisionModel;
}): Promise<Resource> {
  const { id, type, body, model } = input;
  const digest =
    model === "unversioned" ? undefined : (
      await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(JSON.stringify({ id, type, body })),
      )
    );
  const rev =
    digest === undefined ?
      {}
    : {
        rev: Array.from(new Uint8Array(digest), (byte) =>
          byte.toString(16).padStart(2, "0"),
        ).join(""),
      };
  return resourceSchema.parse({
    id: { id, ...rev },
    type,
    body,
    storageClass: "intrinsic",
  });
}

type Discovery = Readonly<{
  base: URL;
  caps: Promise<Resource>;
  channel: Promise<Resource> | undefined;
  descriptor: object;
  link: string;
}>;

export function buildDiscovery(options: BdpHandlerOptions): Discovery {
  const address = scopeUrlSchema.safeParse(options.baseUrl.toString());
  if (!address.success) {
    throw new AppError(
      "validation",
      "The BDP base URL must be an HTTP URL without credentials, query, or fragment",
    );
  }
  const base = address.data;
  const { service, revisionModel = "versioned" } = options;
  const capabilities = scopeCapabilities(options, revisionModel);
  const channel: Promise<Resource> | undefined =
    service.pull === undefined ?
      undefined
    : intrinsic({
        id: changesId,
        type: "channel",
        model: revisionModel,
        body: {
          direction: "source",
          pullSchema: {
            $ref:
              localUrl(base, "bdp/openapi") +
              "#/components/schemas/ChangeEvent",
          },
          retention: "forever",
          cardinality: "broadcast",
        },
      });
  const caps = intrinsic({
    id: capabilitiesId,
    type: "capabilities",
    model: revisionModel,
    body: capabilities,
  });
  const links = {
    serviceDesc: localUrl(base, "bdp/openapi"),
    serviceMeta: localUrl(base, capabilitiesId),
    ...(channel === undefined ? {} : { changes: localUrl(base, changesId) }),
  };
  const link = [
    `<${links.serviceDesc}>; rel="service-desc"`,
    `<${links.serviceMeta}>; rel="service-meta"`,
    ...(links.changes === undefined ?
      []
    : [`<${links.changes}>; rel="tag:bdp.dev,2026:rel/changes"`]),
  ].join(", ");
  const descriptor = {
    version,
    revision,
    base: base.href,
    scope: base.href,
    links,
  };

  return { base, caps, channel, descriptor, link };
}
