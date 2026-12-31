import { type Fault, HTTP_STATUS } from "./contracts.ts";
import type { Problem } from "./contracts/calls.ts";

// The one spelling of a fault, whether a refusal before dispatch or the
// settlement of a Call that ran.

const PROBLEMS = {
  "malformed-request": { status: HTTP_STATUS.BAD_REQUEST, retry: "never" },
  "invalid-parameter": { status: HTTP_STATUS.BAD_REQUEST, retry: "never" },
  unauthenticated: {
    status: HTTP_STATUS.UNAUTHORIZED,
    retry: "after-state-change",
  },
  forbidden: { status: HTTP_STATUS.FORBIDDEN, retry: "after-state-change" },
  "resource-not-found": {
    status: HTTP_STATUS.NOT_FOUND,
    retry: "after-state-change",
  },
  "resource-retired": { status: HTTP_STATUS.GONE, retry: "after-state-change" },
  "revision-mismatch": {
    status: HTTP_STATUS.PRECONDITION_FAILED,
    retry: "after-state-change",
  },
  "precondition-failed": {
    status: HTTP_STATUS.PRECONDITION_FAILED,
    retry: "after-state-change",
  },
  "identity-taken": {
    status: HTTP_STATUS.CONFLICT,
    retry: "after-state-change",
  },
  "referential-integrity": {
    status: HTTP_STATUS.CONFLICT,
    retry: "after-state-change",
  },
  "validation-failed": { status: HTTP_STATUS.BAD_REQUEST, retry: "never" },
  "cursor-expired": { status: HTTP_STATUS.GONE, retry: "never" },
  "request-too-large": {
    status: HTTP_STATUS.CONTENT_TOO_LARGE,
    retry: "never",
  },
  "unsupported-media-type": {
    status: HTTP_STATUS.UNSUPPORTED_MEDIA_TYPE,
    retry: "never",
  },
  "limit-exceeded": {
    status: HTTP_STATUS.UNPROCESSABLE_CONTENT,
    retry: "never",
  },
  "rate-limited": {
    status: HTTP_STATUS.TOO_MANY_REQUESTS,
    retry: "after-delay",
  },
  "capability-not-supported": {
    status: HTTP_STATUS.NOT_IMPLEMENTED,
    retry: "never",
  },
  "temporarily-unavailable": {
    status: HTTP_STATUS.SERVICE_UNAVAILABLE,
    retry: "after-delay",
  },
  "not-acceptable": { status: HTTP_STATUS.NOT_ACCEPTABLE, retry: "never" },
  "unsupported-version": { status: HTTP_STATUS.NOT_ACCEPTABLE, retry: "never" },
  "method-not-allowed": {
    status: HTTP_STATUS.METHOD_NOT_ALLOWED,
    retry: "never",
  },
  "committed-result-unavailable": {
    status: HTTP_STATUS.SERVICE_UNAVAILABLE,
    retry: "never",
  },
  "outcome-unknown": {
    status: HTTP_STATUS.SERVICE_UNAVAILABLE,
    retry: "never",
  },
  "upstream-failure": { status: HTTP_STATUS.BAD_GATEWAY, retry: "never" },
} as const satisfies Readonly<
  Record<Fault["code"], Pick<Problem, "status" | "retry">>
>;

export function problemOf(fault: Fault): Problem {
  const { code, detail, stdlibReason, offendingRecord } = fault;
  return {
    type: `tag:bdp.dev,2026:problem/${code}`,
    title: code.replaceAll("-", " "),
    code,
    ...PROBLEMS[code],
    ...(detail === undefined ? {} : { detail }),
    ...(stdlibReason === undefined ? {} : { stdlibReason }),
    ...(offendingRecord === undefined ? {} : { offendingRecord }),
  };
}
