import type { Fault } from "../contracts.ts";
import type { TransferFormat } from "../contracts/model.ts";
import type { FaultReporter } from "../errors.ts";
import type { Result } from "../result.ts";
import type { BdpStore } from "../store.ts";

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
}>;

// One admitted request in flight. `cause` ties its fault reports together.
export type Exchange = Readonly<{
  scope: Scope;
  request: Request;
  url: URL;
  cause: string;
  // The format the URL named, if any.
  format?: TransferFormat;
}>;

// A refusal before anything is delivered becomes a bare Problem.
export type Answer = Result<Response, Fault>;
