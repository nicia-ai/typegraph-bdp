import { z } from "zod";

import {
  type LiveResource,
  type Metadata,
  PROTOCOL_VERSION,
} from "../contracts.ts";
import type { TransferFormat } from "../contracts/model.ts";
import { toJsonObject } from "../domain/json.ts";
import { withFrontMatter, withVerbatimBody } from "../domain/markdown.ts";
import { MODEL } from "../domain/packages/authorities.ts";
import { ValidationError } from "../errors.ts";
import { ok } from "../result.ts";
import type { Answer, Exchange, Scope } from "./exchange.ts";
import { negotiate, type Offers } from "./formats.ts";
import {
  INDEX,
  type Index,
  renderCapabilities,
  renderIndex,
} from "./overview.ts";
import { readQuery } from "./query.ts";
import { encodeJson, encodeLines, serveDocument } from "./responses.ts";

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
function descriptorOf({ store, about, authorize }: Scope): Metadata {
  return toJsonObject({
    version: PROTOCOL_VERSION,
    ...(store.scope === undefined ? {} : { scope: store.scope }),
    ...(about === undefined ? {} : { about }),
    ...(authorize === undefined ?
      {}
    : { authentication: { methods: [{ scheme: "Bearer", flow: "manual" }] } }),
  });
}

const DISCOVERY: Offers = { formats: ["markdown", "json"] };

// `GET /` answers anyone, and everyone alike.
export function serveRoot({
  scope,
  request,
  query,
  preference,
}: Exchange): Answer {
  const none = readQuery(query, []);
  if (!none.ok) return none;
  const format = negotiate(preference, DISCOVERY);
  if (!format.ok) return format;
  const descriptor = descriptorOf(scope);
  return ok(
    serveDocument(request, {
      format: format.value,
      text:
        format.value === "json" ?
          encodeJson(descriptor)
        : withVerbatimBody(descriptor, "about"),
      headers: { "cache-control": "no-cache" },
    }),
  );
}

// The features and limits of this scope: the record itself, never a resource.
export function serveCapabilities({
  scope,
  request,
  query,
  preference,
}: Exchange): Answer {
  const none = readQuery(query, []);
  if (!none.ok) return none;
  const format = negotiate(preference, DISCOVERY);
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

export const membersOf = (
  { store }: Scope,
  index: Index,
): ReadonlyArray<LiveResource> =>
  store.descriptors.filter(
    ({ type, authority }) =>
      authority === MODEL && type === INDEX[index].member,
  );

// The installed types or operations, as links or as whole descriptors.
export function serveIndex(
  { scope, request, query }: Exchange,
  input: Readonly<{ index: Index; format: TransferFormat }>,
): Answer {
  const none = readQuery(query, []);
  if (!none.ok) return none;
  const { index, format } = input;
  const members = membersOf(scope, index);
  return ok(
    serveDocument(request, {
      format,
      text:
        format === "json" ? encodeJson(members)
        : format === "jsonl" ? encodeLines(members)
        : withFrontMatter(
            members,
            renderIndex(index, { members, base: scope.base.href }),
          ),
    }),
  );
}
