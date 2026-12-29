import { z } from "zod";

import { type Fault, LIMITS } from "../contracts.ts";
import { invalid, malformed } from "../domain/fault.ts";
import {
  type Access,
  type Authentication,
  authenticationSchema,
} from "../http/authentication.ts";
import { type BearerToken, mintBearer } from "../http/bearer.ts";
import { readText } from "../http/body.ts";
import { requestFormat } from "../http/formats.ts";
import { parseJson, parseWith } from "../parsing.ts";
import { assertNever, type Result } from "../result.ts";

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
): Promise<Result<StoreRequest, Fault>> {
  const media = requestFormat(request, ["json"]);
  if (!media.ok) return media;
  const text = await readText(request, LIMITS.requestBodyBytes);
  if (!text.ok) return text;
  const json = parseJson(text.value);
  if (!json.ok) return malformed("Expected a JSON store request");
  const parsed = parseWith(storeRequestSchema, json.value);
  return parsed.ok ? parsed : invalid(parsed.error);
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
