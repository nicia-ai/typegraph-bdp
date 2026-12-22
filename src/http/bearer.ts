import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

import { z } from "zod";

import { AppError } from "../errors.ts";
import { parseWith } from "../parsing.ts";
import type { Authorize } from "./exchange.ts";
import { refusal } from "./responses.ts";

// 256 bits of entropy; base64url is a subset of the b64token alphabet.
const MINTED_TOKEN_BYTES = 32;

// As many characters as 192 random bits take in base64. A minted token has 43.
const MINIMUM_TOKEN_LENGTH = 32;

// A token the service admits: an RFC 6750 b64token long enough to resist
// guessing. Every token an operator configures and every token the service
// mints is one. A request's `Authorization` header is not parsed with it: any
// presented token is hashed and compared.
export const bearerTokenSchema = z
  .string()
  .min(
    MINIMUM_TOKEN_LENGTH,
    `Expected a bearer token of at least ${String(MINIMUM_TOKEN_LENGTH)} characters`,
  )
  .regex(/^[A-Za-z0-9._~+/-]+=*$/u, "Expected an RFC 6750 bearer token")
  .brand<"BearerToken">();
export type BearerToken = z.output<typeof bearerTokenSchema>;

// The hex SHA-256 digest a token is kept as, so the token itself is never stored.
export const bearerDigestSchema = z
  .string()
  .regex(/^[0-9a-f]{64}$/u)
  .brand<"BearerDigest">();
export type BearerDigest = z.output<typeof bearerDigestSchema>;

const digestOf = (value: string): Buffer =>
  createHash("sha256").update(value).digest();

// A value the service derives itself; failing its schema is an internal fault.
function derived<S extends z.ZodType>(schema: S, value: string): z.output<S> {
  const parsed = parseWith(schema, value);
  if (!parsed.ok)
    throw new AppError(
      "internal",
      `Derived an invalid credential: ${parsed.error}`,
    );
  return parsed.value;
}

export function digestBearer(token: BearerToken): BearerDigest {
  return derived(bearerDigestSchema, digestOf(token).toString("hex"));
}

export type MintedBearer = Readonly<{
  token: BearerToken;
  digest: BearerDigest;
}>;

export function mintBearer(): MintedBearer {
  const token = derived(
    bearerTokenSchema,
    randomBytes(MINTED_TOKEN_BYTES).toString("base64url"),
  );
  return { token, digest: digestBearer(token) };
}

// Admits a request whose `Authorization: Bearer <token>` hashes to the
// expected digest. Comparing digests keeps the comparison constant-time
// whatever length the caller sends.
function authorizeDigest(expected: Buffer): Authorize {
  return (request) => {
    const bearer = /^Bearer (\S+)$/iu.exec(
      request.headers.get("authorization") ?? "",
    )?.[1];
    if (bearer !== undefined && timingSafeEqual(digestOf(bearer), expected))
      return undefined;
    const response = refusal({ code: "unauthenticated" });
    response.headers.set("www-authenticate", "Bearer");
    return response;
  };
}

export function authorizeBearer(token: BearerToken): Authorize {
  return authorizeDigest(digestOf(token));
}

export function authorizeBearerDigest(digest: BearerDigest): Authorize {
  return authorizeDigest(Buffer.from(digest, "hex"));
}
