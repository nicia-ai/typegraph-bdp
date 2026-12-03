export type ErrorKind =
  | "validation"
  | "unauthorized"
  | "not_found"
  | "conflict"
  | "too_large"
  | "unsupported"
  | "upstream"
  | "internal";

export class AppError extends Error {
  readonly kind: ErrorKind;

  constructor(kind: ErrorKind, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "AppError";
    this.kind = kind;
  }
}

export class ValidationError extends AppError {
  constructor(message: string, options?: ErrorOptions) {
    super("validation", message, options);
    this.name = "ValidationError";
  }
}

export class UpstreamError extends AppError {
  constructor(service: string, reason: string, options?: ErrorOptions) {
    super("upstream", `${service}: ${reason}`, options);
    this.name = "UpstreamError";
  }
}

export function isUpstreamFault(error: unknown): boolean {
  return error instanceof AppError && error.kind === "upstream";
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export type FaultReport = Readonly<{ error: unknown; cause: string }>;
export type FaultReporter = (report: FaultReport) => void;

// A fault that becomes a 5xx reply is otherwise invisible to the operator.
export const reportToConsole: FaultReporter = ({ error, cause }) => {
  console.error(`BDP request ${cause} failed:`, error);
};

async function guardWith<T>(
  run: () => Promise<T>,
  wrap: (error: unknown) => AppError,
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw wrap(error);
  }
}

// Wraps calls to an upstream service so unknown faults become typed upstream errors with cause.
export function guardUpstream<T>(
  what: string,
  run: () => Promise<T>,
): Promise<T> {
  return guardWith(
    run,
    (error) => new UpstreamError(what, errorMessage(error), { cause: error }),
  );
}

// Wraps local I/O (embedded storage, bundled files, the listener). Its faults are the server's own.
export function guardLocal<T>(what: string, run: () => Promise<T>): Promise<T> {
  return guardWith(
    run,
    (error) =>
      new AppError("internal", `${what}: ${errorMessage(error)}`, {
        cause: error,
      }),
  );
}
