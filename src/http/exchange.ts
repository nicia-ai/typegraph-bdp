import { createHash } from "node:crypto";

import type { Fault } from "../contracts.ts";
import type { FaultReporter } from "../errors.ts";
import { ok, type Result } from "../result.ts";
import type { BdpStore } from "../store.ts";
import { type Preference, readNamedFormat } from "./formats.ts";
import { FORMAT_CONTROL, type Pairs, takeControl } from "./query.ts";
import type { Snapshots } from "./snapshots.ts";

// Admits a request by answering nothing, or refuses it with the reply to send.
export type Authorize = (
  request: Request,
) => Response | undefined | Promise<Response | undefined>;

// Everything a request is answered from, fixed when the handler is created.
export type Scope = Readonly<{
  store: BdpStore;
  // The public discovery URL, always ending in a slash.
  base: URL;
  // Markdown that says what the scope is for.
  about: string | undefined;
  authorize: Authorize | undefined;
  reportFault: FaultReporter;
  snapshots: Snapshots;
}>;

// One admitted request before its query is read. `cause` ties its fault reports
// together.
export type Intake = Readonly<{
  scope: Scope;
  request: Request;
  url: URL;
  cause: string;
}>;
export type Exchange = Intake &
  Readonly<{
    // The query, less the format it names.
    query: Pairs;
    preference: Preference;
  }>;

// A refusal before anything is delivered becomes a bare Problem.
export type Answer = Result<Response, Fault>;

// A GET as its query leaves it, once the format it may name is taken out.
export function withNamedFormat(
  intake: Intake,
  pairs: Pairs,
): Result<Exchange, Fault> {
  const accept = intake.request.headers.get("accept");
  const control = takeControl(pairs, FORMAT_CONTROL);
  if (!control.ok) return control;
  const { value, rest } = control.value;
  if (value === undefined)
    return ok({ ...intake, query: rest, preference: { accept } });
  const format = readNamedFormat(value);
  return format.ok ?
      ok({
        ...intake,
        query: rest,
        preference: { accept, named: { format: format.value, by: "url" } },
      })
    : format;
}

// Whom a scope that authorizes admitted, without holding the credential.
export function callerOf({ scope, request }: Intake): string | undefined {
  const credential = request.headers.get("authorization");
  return scope.authorize === undefined || credential === null ?
      undefined
    : createHash("sha256").update(credential).digest("base64url");
}
