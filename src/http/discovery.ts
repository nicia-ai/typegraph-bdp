import { z } from "zod";

import { type LiveResource, PROTOCOL_VERSION } from "../contracts.ts";
import { withFrontMatter } from "../domain/markdown.ts";
import { MODEL, modelMember } from "../domain/packages/authorities.ts";
import { ValidationError } from "../errors.ts";
import { ok } from "../result.ts";
import type { Answer, Exchange, Scope } from "./exchange.ts";
import { negotiate } from "./formats.ts";
import { renderCapabilities, renderIndex, renderOverview } from "./overview.ts";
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
      serviceMeta: scopeActionUrl(base, "capabilities"),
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
  const descriptor = descriptorOf(scope);
  if (format.value === "json")
    return ok(
      serveDocument(request, { format: "json", text: encodeJson(descriptor) }),
    );
  const admitted = (await scope.authorize?.(request)) === undefined;
  const { base, about } = scope;
  const text = withFrontMatter(
    descriptor,
    renderOverview({
      version: PROTOCOL_VERSION,
      about,
      links: [
        { label: "Capabilities", url: scopeActionUrl(base, "capabilities") },
        ...(admitted ?
          [
            { label: "Types", url: scopeActionUrl(base, "types") },
            { label: "Operations", url: scopeActionUrl(base, "operations") },
          ]
        : []),
      ],
    }),
  );
  return ok(serveDocument(request, { format: "markdown", text }));
}

// The features and limits of this scope: the record itself, never a resource.
export function serveCapabilities({ scope, request, url }: Exchange): Answer {
  const query = readQuery(url, []);
  if (!query.ok) return query;
  const format = negotiate(request, ["json", "markdown"], "markdown");
  if (!format.ok) return format;
  const { capabilities } = scope.store;
  return ok(
    serveDocument(request, {
      format: format.value,
      text:
        format.value === "json" ?
          encodeJson(capabilities)
        : withFrontMatter(capabilities, renderCapabilities(capabilities)),
      headers: serviceLink(scope),
    }),
  );
}

// RFC 8288: every read of this scope points back at its discovery URL.
export const serviceLink = ({
  base,
}: Scope): Readonly<Record<string, string>> => ({
  link: `<${base.href}>; rel="service"`,
});

export const INDEXES = ["types", "operations"] as const;
type Index = (typeof INDEXES)[number];
const INDEXED_TYPE = {
  types: modelMember.beadType,
  operations: modelMember.operation,
} as const satisfies Readonly<Record<Index, string>>;

export const membersOf = (
  { store }: Scope,
  index: Index,
): ReadonlyArray<LiveResource> =>
  store.descriptors.filter(
    ({ type, authority }) =>
      authority === MODEL && type === INDEXED_TYPE[index],
  );

// The installed types or operations, as links or as whole descriptors.
export function serveIndex(
  { scope, request, url }: Exchange,
  index: Index,
): Answer {
  const query = readQuery(url, []);
  if (!query.ok) return query;
  const format = negotiate(request, ["json", "jsonl", "markdown"], "markdown");
  if (!format.ok) return format;
  const members = membersOf(scope, index);
  return ok(
    serveDocument(request, {
      format: format.value,
      text:
        format.value === "json" ? encodeJson(members)
        : format.value === "jsonl" ? encodeLines(members)
        : withFrontMatter(
            members,
            renderIndex(index, { members, base: scope.base.href }),
          ),
    }),
  );
}
