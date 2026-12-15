import { z } from "zod";

import { SPEC_REVISION } from "../domain/authority.ts";
import { capabilitiesId } from "../domain/intrinsic-lifecycle.ts";
import { AppError } from "../errors.ts";
import { localUrl, scopeActionUrl } from "./route.ts";

// The BDP release this scope's discovery document declares.
const version = "0.2.3";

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
  if (!address.success) {
    throw new AppError(
      "validation",
      "The BDP base URL must be an HTTP URL without credentials, query, or fragment",
    );
  }
  return address.data;
}

// The discovery document served at the scope root, and the Link header that
// mirrors its metadata and change log relations. Only the header names the
// OpenAPI description, which the body has no relation for.
export type ScopeDescription = Readonly<{ document: string; link: string }>;

export function describeScope(
  input: Readonly<{ base: URL; offersChanges: boolean }>,
): ScopeDescription {
  const { base, offersChanges } = input;
  const links = {
    serviceMeta: localUrl(base, capabilitiesId),
    ...(offersChanges ? { changes: scopeActionUrl(base, "changes") } : {}),
  };
  const link = [
    `<${localUrl(base, "bdp/openapi")}>; rel="service-desc"; type="application/openapi+json"`,
    `<${links.serviceMeta}>; rel="service-meta"`,
    ...(links.changes === undefined ?
      []
    : [`<${links.changes}>; rel="tag:bdp.dev,2026:rel/changes"`]),
  ].join(", ");
  const document = JSON.stringify({
    version,
    revision: SPEC_REVISION,
    base: base.href,
    scope: base.href,
    links,
  });
  return { document, link };
}

export function serveDiscovery(description: ScopeDescription): Response {
  return new Response(description.document, {
    headers: { "content-type": "application/json", link: description.link },
  });
}
