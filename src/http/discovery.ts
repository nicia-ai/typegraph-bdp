import { z } from "zod";

import { type LiveResource, PROTOCOL_VERSION } from "../contracts.ts";
import { MODEL, modelMember } from "../domain/packages/authorities.ts";
import { localUrl } from "../domain/resource-url.ts";
import { ValidationError } from "../errors.ts";
import { ok } from "../result.ts";
import type { Answer, Exchange, Scope } from "./exchange.ts";
import { negotiate } from "./formats.ts";
import { renderIndex, renderOverview } from "./overview.ts";
import { readQuery } from "./query.ts";
import { encodeJson, encodeLines, serveDocument } from "./responses.ts";
import { scopeActionUrl } from "./route.ts";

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

// The scope's base URL, always ending in a slash. A base the handler cannot
// serve under is a configuration fault.
export function scopeBase(baseUrl: string | URL): URL {
  const address = scopeUrlSchema.safeParse(baseUrl.toString());
  if (!address.success)
    throw new ValidationError(
      "The BDP base URL must be an HTTP URL without credentials, query, or fragment",
    );
  return address.data;
}

// The public description of a scope, the same for every caller.
function descriptorOf({ store, base, about, authorize }: Scope): object {
  return {
    version: PROTOCOL_VERSION,
    ...(about === undefined ? {} : { about }),
    ...(store.scope === undefined ? {} : { scope: store.scope }),
    ...(authorize === undefined ?
      {}
    : { authentication: { methods: [{ scheme: "Bearer", flow: "manual" }] } }),
    links: {
      serviceMeta: localUrl(base.href, store.capabilities.id.id),
      ...(store.changes === undefined ?
        {}
      : { changes: scopeActionUrl(base, "changes") }),
    },
  };
}

// `GET /` answers anyone. Its overview links to an index only for a caller who
// may read it.
export async function serveRoot(exchange: Exchange): Promise<Answer> {
  const { scope, request, url } = exchange;
  const query = readQuery(url, []);
  if (!query.ok) return query;
  const format = negotiate(request, ["json", "markdown"], "markdown");
  if (!format.ok) return format;
  if (format.value === "json")
    return ok(
      serveDocument(request, {
        format: "json",
        text: encodeJson(descriptorOf(scope)),
      }),
    );
  const admitted = (await scope.authorize?.(request)) === undefined;
  const { base, about, store } = scope;
  const text = renderOverview({
    version: PROTOCOL_VERSION,
    about,
    links: [
      {
        label: "Capabilities",
        url: localUrl(base.href, store.capabilities.id.id),
      },
      ...(admitted ?
        [
          { label: "Types", url: scopeActionUrl(base, "types") },
          { label: "Operations", url: scopeActionUrl(base, "operations") },
        ]
      : []),
    ],
  });
  return ok(serveDocument(request, { format: "markdown", text }));
}

const INDEXED_TYPE = {
  types: modelMember.beadType,
  operations: modelMember.operation,
} as const;

// The installed types or operations, as links or as whole descriptors.
export function serveIndex(
  { scope, request, url }: Exchange,
  index: keyof typeof INDEXED_TYPE,
): Answer {
  const query = readQuery(url, []);
  if (!query.ok) return query;
  const format = negotiate(request, ["json", "jsonl", "markdown"], "markdown");
  if (!format.ok) return format;
  const members = scope.store.descriptors.filter(
    ({ type, authority }) =>
      authority === MODEL && type === INDEXED_TYPE[index],
  );
  return ok(
    serveDocument(request, {
      format: format.value,
      text:
        format.value === "json" ? encodeJson(members)
        : format.value === "jsonl" ? encodeLines(members)
        : renderIndex(index, { members, base: scope.base.href }),
    }),
  );
}

export const isCapabilities = (
  { store }: Scope,
  { id }: Pick<LiveResource, "id">,
): boolean => id.id === store.capabilities.id.id;
