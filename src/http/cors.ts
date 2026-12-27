import { HTTP_STATUS } from "../contracts.ts";

// Every request header the handler reads that is not CORS-safelisted for every
// value, and the one a client revalidates its own cache with.
export const CORS_REQUEST_HEADERS = [
  "Accept",
  "Authorization",
  "BDP-Import-Key",
  "BDP-Request-Metadata",
  "BDP-Version",
  "Cache-Control",
  "Content-Type",
  "If-None-Match",
  "Last-Event-ID",
] as const;

// Every response header a browser client needs, safelisted or not.
export const CORS_RESPONSE_HEADERS = [
  "Allow",
  "BDP-Call-Id",
  "BDP-Cause",
  "BDP-Change-Epoch",
  "BDP-Version",
  "Cache-Control",
  "ETag",
  "Link",
  "Retry-After",
  "Vary",
  "WWW-Authenticate",
] as const;

// The request headers that can change what is served.
const SELECTED = ["Accept", "BDP-Version", "BDP-Request-Metadata"].join(", ");

const CORS_METHODS = ["GET", "HEAD", "POST"] as const;
const PREFLIGHT_MAX_AGE_SECONDS = 86_400;

// Every reply, whether the handler or the transport around it made it, is
// readable from any origin. Access is decided by `authorize` from request
// headers, never by ambient browser credentials, so no origin is granted
// credentialed access and the wildcard is safe.
export function withReplyHeaders(headers: Headers): Headers {
  headers.set("access-control-allow-origin", "*");
  headers.set(
    "access-control-expose-headers",
    CORS_RESPONSE_HEADERS.join(", "),
  );
  const varied = headers.get("vary");
  // A Worker passes on replies the handler already dressed.
  if (varied?.includes(SELECTED) !== true) headers.append("vary", SELECTED);
  return headers;
}

// Preflights carry no credentials, so they are answered before authorization.
export function preflight(): Response {
  return new Response(null, {
    status: HTTP_STATUS.NO_CONTENT,
    headers: {
      allow: ["OPTIONS", ...CORS_METHODS].join(", "),
      "access-control-allow-methods": CORS_METHODS.join(", "),
      "access-control-allow-headers": CORS_REQUEST_HEADERS.join(", "),
      "access-control-max-age": String(PREFLIGHT_MAX_AGE_SECONDS),
    },
  });
}
