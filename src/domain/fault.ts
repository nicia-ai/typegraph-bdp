import type { Fault } from "../contracts.ts";
import { err, type Result } from "../result.ts";

// The refusals most rules answer with, each a fault that names its reason.

export const refuse = (
  code: Fault["code"],
  detail: string,
): Result<never, Fault> => err({ code, detail });

export const invalid = (
  detail: string,
  stdlibReason?: Fault["stdlibReason"],
): Result<never, Fault> =>
  err({
    code: "invalid-parameter",
    detail,
    ...(stdlibReason === undefined ? {} : { stdlibReason }),
  });

export const malformed = (detail: string): Result<never, Fault> =>
  refuse("malformed-request", detail);
