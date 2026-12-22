import { type Fault, HTTP_STATUS } from "./contracts.ts";
import type { Problem } from "./contracts/calls.ts";

// The one spelling of a fault, whether a refusal before dispatch or the
// settlement of a Call that ran.

const STATUS_BY_CODE = {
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
  "unsupported-media-type": HTTP_STATUS.UNSUPPORTED_MEDIA_TYPE,
  "limit-exceeded": HTTP_STATUS.BAD_REQUEST,
  "rate-limited": HTTP_STATUS.TOO_MANY_REQUESTS,
  "capability-not-supported": HTTP_STATUS.NOT_IMPLEMENTED,
  "temporarily-unavailable": HTTP_STATUS.SERVICE_UNAVAILABLE,
  "not-acceptable": HTTP_STATUS.NOT_ACCEPTABLE,
  "committed-result-unavailable": HTTP_STATUS.SERVICE_UNAVAILABLE,
  "upstream-failure": HTTP_STATUS.BAD_GATEWAY,
} as const satisfies Readonly<Record<Fault["code"], number>>;

const RETRY_AFTER_DELAY: ReadonlySet<Fault["code"]> = new Set([
  "rate-limited",
  "temporarily-unavailable",
]);
const RETRY_AFTER_CHANGE: ReadonlySet<Fault["code"]> = new Set([
  "revision-mismatch",
  "precondition-failed",
  "identity-taken",
  "referential-integrity",
]);

export function problemOf(fault: Fault): Problem {
  const { code, detail, stdlibReason } = fault;
  return {
    type: `tag:bdp.dev,2026:problem/${code}`,
    title: code.replaceAll("-", " "),
    status: STATUS_BY_CODE[code],
    code,
    retry:
      RETRY_AFTER_DELAY.has(code) ? "after-delay"
      : RETRY_AFTER_CHANGE.has(code) ? "after-state-change"
      : "never",
    ...(detail === undefined ? {} : { detail }),
    ...(stdlibReason === undefined ? {} : { stdlibReason }),
  };
}
