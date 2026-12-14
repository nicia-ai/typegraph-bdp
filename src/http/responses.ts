import { type Fault, HTTP_STATUS } from "../contracts.ts";
import { isUpstreamFault } from "../errors.ts";

const PROBLEM_MEDIA_TYPE = "application/problem+json";

const statusByCode = {
  "malformed-request": HTTP_STATUS.BAD_REQUEST,
  "invalid-parameter": HTTP_STATUS.BAD_REQUEST,
  unauthenticated: HTTP_STATUS.UNAUTHORIZED,
  forbidden: HTTP_STATUS.FORBIDDEN,
  "resource-not-found": HTTP_STATUS.NOT_FOUND,
  "resource-erased": HTTP_STATUS.GONE,
  "revision-mismatch": HTTP_STATUS.PRECONDITION_FAILED,
  "precondition-failed": HTTP_STATUS.PRECONDITION_FAILED,
  "identity-taken": HTTP_STATUS.CONFLICT,
  "referential-integrity": HTTP_STATUS.CONFLICT,
  "validation-failed": HTTP_STATUS.BAD_REQUEST,
  "cursor-expired": HTTP_STATUS.GONE,
  "request-too-large": HTTP_STATUS.CONTENT_TOO_LARGE,
  "limit-exceeded": HTTP_STATUS.BAD_REQUEST,
  "rate-limited": HTTP_STATUS.TOO_MANY_REQUESTS,
  "capability-not-supported": HTTP_STATUS.METHOD_NOT_ALLOWED,
  "channel-not-pullable": HTTP_STATUS.METHOD_NOT_ALLOWED,
  "channel-not-pushable": HTTP_STATUS.METHOD_NOT_ALLOWED,
  "unsupported-media-type": HTTP_STATUS.UNSUPPORTED_MEDIA_TYPE,
  "temporarily-unavailable": HTTP_STATUS.SERVICE_UNAVAILABLE,
} as const satisfies Readonly<Record<Fault["code"], number>>;

function retryAdvice(
  status: number,
): "after-delay" | "after-state-change" | "never" {
  if (
    status === HTTP_STATUS.TOO_MANY_REQUESTS ||
    status === HTTP_STATUS.SERVICE_UNAVAILABLE
  )
    return "after-delay";
  if (
    status === HTTP_STATUS.CONFLICT ||
    status === HTTP_STATUS.PRECONDITION_FAILED
  )
    return "after-state-change";
  return "never";
}

export function problem(
  fault: Fault,
  status: number = statusByCode[fault.code],
): Response {
  return Response.json(
    {
      type: `tag:bdp.dev,2026:problem/${fault.code}`,
      code: fault.code,
      title: fault.code.replaceAll("-", " "),
      status,
      retry: retryAdvice(status),
      ...(fault.detail === undefined ? {} : { detail: fault.detail }),
    },
    { status, headers: { "content-type": PROBLEM_MEDIA_TYPE } },
  );
}

export function invalid(detail: string): Response {
  return problem({ code: "invalid-parameter", detail });
}

export function malformed(detail: string): Response {
  return problem({ code: "malformed-request", detail });
}

// RFC 9110 §15.5.6: a 405 names the methods its target does allow.
export function unsupported(
  detail: string,
  allow?: ReadonlyArray<string>,
): Response {
  const response = problem({ code: "capability-not-supported", detail });
  if (allow !== undefined) response.headers.set("Allow", allow.join(", "));
  return response;
}

export function missing(): Response {
  return problem({ code: "resource-not-found" });
}

// A deliberate "up but declining, retry later" (D.8).
const RETRY_AFTER_SECONDS = 5;
export function unavailable(): Response {
  const response = problem({ code: "temporarily-unavailable" });
  response.headers.set("retry-after", String(RETRY_AFTER_SECONDS));
  return response;
}

// BDP defines no problem code for a server fault, so the reply is a plain RFC 9457
// problem. A failed upstream dependency is a gateway failure, anything else is internal.
export function serverFailure(error: unknown): Response {
  const [status, title] =
    isUpstreamFault(error) ?
      [HTTP_STATUS.BAD_GATEWAY, "Bad Gateway"]
    : [HTTP_STATUS.INTERNAL_SERVER_ERROR, "Internal Server Error"];
  return Response.json(
    { type: "about:blank", title, status },
    { status, headers: { "content-type": PROBLEM_MEDIA_TYPE } },
  );
}
