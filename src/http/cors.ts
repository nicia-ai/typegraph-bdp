import { HTTP_STATUS } from "../contracts.ts";

// Every request header the handler reads that is not CORS-safelisted for every
// value.
export const CORS_REQUEST_HEADERS = [
  "Accept",
  "Authorization",
  "Content-Type",
  "If-None-Match",
  "Last-Event-ID",
] as const;

// Every response header a browser client needs beyond the CORS-safelisted ones.
export const CORS_RESPONSE_HEADERS = [
  "Allow",
  "ETag",
  "Link",
  "Retry-After",
  "WWW-Authenticate",
] as const;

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
  headers.append("vary", "Accept");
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
