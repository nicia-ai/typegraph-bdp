import { z } from "zod";

import {
  type Access,
  type Authentication,
  authenticationSchema,
} from "../http/authentication.ts";
import { type BearerToken, mintBearer } from "../http/bearer.ts";
import { type Input, readJsonBody } from "../http/input.ts";
import { invalid } from "../http/responses.ts";
import { parseWith } from "../parsing.ts";
import { assertNever, err } from "../result.ts";

// A store chooses its authentication when it is created and keeps it for good.
const storeRequestSchema = z
  .strictObject({ authentication: authenticationSchema })
  .readonly();
type StoreRequest = z.output<typeof storeRequestSchema>;

type AccessOf<A extends Authentication> = Extract<
  Access,
  Readonly<{ authentication: A }>
>;

// The access a new store keeps, and the credentials its creator receives once.
// Only a bearer-token store has a token, and it always has one.
export type StoreGrant =
  | Readonly<{
      access: AccessOf<"unauthenticated">;
      credentials: Readonly<{ token?: never }>;
    }>
  | Readonly<{
      access: AccessOf<"bearer-token">;
      credentials: Readonly<{ token: BearerToken }>;
    }>;

export async function readStoreRequest(
  request: Request,
): Promise<Input<StoreRequest>> {
  const raw = await readJsonBody(request, "Expected a JSON store request");
  if (!raw.ok) return raw;
  const parsed = parseWith(storeRequestSchema, raw.value);
  return parsed.ok ? parsed : err(invalid(parsed.error));
}

export function grantStoreAccess(authentication: Authentication): StoreGrant {
  switch (authentication) {
    case "unauthenticated":
      return { access: { authentication }, credentials: {} };
    case "bearer-token": {
      const { token, digest } = mintBearer();
      return {
        access: { authentication, tokenDigest: digest },
        credentials: { token },
      };
    }
    default:
      return assertNever(authentication);
  }
}
