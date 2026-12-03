import { AppError } from "./errors.ts";

// Expected failures a caller branches on are returned as a Result, not thrown.
// Faults (broken dependencies, invariant violations) are thrown as AppError.

export type Result<T, E> =
  Readonly<{ ok: true; value: T }> | Readonly<{ ok: false; error: E }>;

export function ok<T>(value: T): Result<T, never> {
  return { ok: true, value };
}

export function err<E>(error: E): Result<never, E> {
  return { ok: false, error };
}

export function mapResult<T, U, E>(
  result: Result<T, E>,
  transform: (value: T) => U,
): Result<U, E> {
  return result.ok ? ok(transform(result.value)) : result;
}

// Exhaustiveness helper for discriminated-union switch statements.
export function assertNever(value: never, label = "unexpected value"): never {
  throw new AppError("internal", `${label}: ${JSON.stringify(value)}`);
}

// Replaces non-null assertions (`!`) with a descriptive internal fault.
export function requireDefined<T>(value: T | undefined, message: string): T {
  if (value === undefined) {
    throw new AppError("internal", message);
  }
  return value;
}
