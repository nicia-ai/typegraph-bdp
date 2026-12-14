import { HTTP_STATUS } from "../contracts.ts";

// Every request header the handler reads that is not CORS-safelisted for every value.
export const CORS_REQUEST_HEADERS = [
  "Accept",
  "Authorization",
  "BDP-Cause",
  "BDP-Metadata",
  "BDP-Provenance",
  "Content-Type",
  "Idempotency-Key",
  "If-Match",
  "If-None-Match",
  "transport",
] as const;

// Every response header a browser client needs beyond the CORS-safelisted
// ones: D.10's list, the delay a 503 asks for, and the challenge an
// authenticating scope answers with.
export const CORS_RESPONSE_HEADERS = [
  "BDP-Cause",
  "BDP-Cursor",
  "BDP-Metadata",
  "BDP-Transaction",
  "Content-Location",
  "ETag",
  "Link",
  "Location",
  "Retry-After",
  "WWW-Authenticate",
] as const;

const CORS_METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"] as const;
const PREFLIGHT_MAX_AGE_SECONDS = 86_400;

// A pull's representation follows its transport, so a shared cache must key on
// it, and on Accept, as every content-negotiated read names.
const NEGOTIATED_REQUEST_HEADERS = ["Accept", "transport"] as const;

// Every reply, whether the handler or the transport around it made it, names
// its cause and is readable from any origin. Access is decided by `authorize`
// from request headers, never by ambient browser credentials, so no origin is
// granted credentialed access and the wildcard is safe.
export function withReplyHeaders(headers: Headers, cause: string): Headers {
  headers.set("BDP-Cause", cause);
  headers.set("Access-Control-Allow-Origin", "*");
  headers.set(
    "Access-Control-Expose-Headers",
    CORS_RESPONSE_HEADERS.join(", "),
  );
  headers.set("Vary", NEGOTIATED_REQUEST_HEADERS.join(", "));
  return headers;
}

// Preflights carry no credentials, so they are answered before authorization.
export function preflight(): Response {
  return new Response(null, {
    status: HTTP_STATUS.NO_CONTENT,
    headers: {
      Allow: ["OPTIONS", ...CORS_METHODS].join(", "),
      "Access-Control-Allow-Methods": CORS_METHODS.join(", "),
      "Access-Control-Allow-Headers": CORS_REQUEST_HEADERS.join(", "),
      "Access-Control-Max-Age": String(PREFLIGHT_MAX_AGE_SECONDS),
    },
  });
}
