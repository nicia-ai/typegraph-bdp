import { z } from "zod";

import { assertNever } from "../result.ts";
import { authorizeBearerDigest, bearerDigestSchema } from "./bearer.ts";
import type { BdpHandlerOptions } from "./handler.ts";

// How a deployed scope admits requests. Each mode is handled by an exhaustive
// switch wherever a scope is opened, so a new mode is compiled into every one.
const AUTHENTICATIONS = ["unauthenticated", "bearer-token"] as const;
export const authenticationSchema = z.enum(AUTHENTICATIONS);
export type Authentication = z.output<typeof authenticationSchema>;

// What a scope keeps to admit requests: nothing, or the digest of its token.
export const accessSchema = z.discriminatedUnion("authentication", [
  z.strictObject({ authentication: z.literal("unauthenticated") }).readonly(),
  z
    .strictObject({
      authentication: z.literal("bearer-token"),
      tokenDigest: bearerDigestSchema,
    })
    .readonly(),
]);
export type Access = z.output<typeof accessSchema>;

// The one place an access becomes the handler's `authorize` option.
export function authorizationFor(
  access: Access,
): Pick<BdpHandlerOptions, "authorize"> {
  switch (access.authentication) {
    case "unauthenticated":
      return {};
    case "bearer-token":
      return { authorize: authorizeBearerDigest(access.tokenDigest) };
    default:
      return assertNever(access);
  }
}
