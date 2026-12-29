import { z } from "zod";

import { type Fault, HTTP_STATUS, type JsonValue } from "../../contracts.ts";
import { guardUpstream, UpstreamError, ValidationError } from "../../errors.ts";
import { parseJsonWith } from "../../parsing.ts";
import { brainAddress, brainEnvelope, errorEnvelope } from "./wire.ts";

// One Brain over its public HTTP API, reached with one Brain key.

export const SERVICE = "Nicia Brain API";
const TIMEOUT_MS = 15_000;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const DETAIL_LENGTH = 500;

const optionsSchema = z
  .strictObject({
    apiOrigin: z.url().transform((value) => new URL(value)),
    brain: brainAddress,
    brainId: brainAddress,
    brainKey: z.string().regex(/^nbk_[a-zA-Z0-9_-]+$/u),
  })
  .readonly();

export type BrainOptions = Readonly<{
  apiOrigin: string;
  brain: string;
  // The immutable ID the Brain address must resolve to before any record is served.
  brainId: string;
  brainKey: string;
  fetch?: typeof globalThis.fetch;
}>;

type BrainRequest = Readonly<{
  method: "GET" | "POST" | "PATCH" | "DELETE";
  // Beneath the Brain's own path.
  path: string;
  query?: Readonly<Record<string, string>>;
  headers?: Readonly<Record<string, string>>;
  body?: JsonValue;
}>;

export type BrainClient = Readonly<{
  send: (request: BrainRequest) => Promise<Response>;
}>;

function isApiOrigin(url: URL): boolean {
  const secure =
    url.protocol === "https:" ||
    (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname));
  return secure && url.href === `${url.origin}/`;
}

async function reach<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await guardUpstream(SERVICE, operation);
  } catch (cause) {
    throw new UpstreamError(SERVICE, "Request failed.", { cause });
  }
}

export async function read<S extends z.ZodType>(
  response: Response,
  schema: S,
  what: string,
): Promise<z.output<S>> {
  const parsed = parseJsonWith(await reach(() => response.text()), schema);
  if (parsed.ok) return parsed.value;
  throw new UpstreamError(
    SERVICE,
    `${what} response was not understood: ${parsed.error}`,
  );
}

const discard = async (response: Response): Promise<void> => {
  await response.body?.cancel().catch(() => undefined);
};

// An answer a read has no use for. What it says is not relayed.
export async function unexpected(
  response: Response,
  what: string,
): Promise<UpstreamError> {
  await discard(response);
  return new UpstreamError(
    SERVICE,
    `${what} request returned HTTP ${response.status}.`,
  );
}

export type Refusal = Readonly<{
  status: number;
  reason: string | undefined;
  detail: string;
}>;

// Why Nicia refused a write, in its own words: they are about what the caller
// sent.
export async function refusalOf(response: Response): Promise<Refusal> {
  const parsed = parseJsonWith(
    await reach(() => response.text()),
    errorEnvelope,
  );
  const { status } = response;
  return parsed.ok ?
      {
        status,
        reason: parsed.value.error.details?.reason,
        detail: parsed.value.error.message.slice(0, DETAIL_LENGTH),
      }
    : {
        status,
        reason: undefined,
        detail: `Nicia refused this with HTTP ${status}`,
      };
}

// The fault a refusal is on any write, or `undefined` where the write itself
// decides. A status that leaves the effect in doubt throws.
export function refusalFault({ status, detail }: Refusal): Fault | undefined {
  switch (status) {
    case HTTP_STATUS.BAD_REQUEST:
      return { code: "validation-failed", detail };
    case HTTP_STATUS.FORBIDDEN:
      return { code: "forbidden", detail };
    case HTTP_STATUS.CONTENT_TOO_LARGE:
      return { code: "request-too-large", detail };
    case HTTP_STATUS.TOO_MANY_REQUESTS:
      return { code: "rate-limited", detail };
    case HTTP_STATUS.NOT_FOUND:
    case HTTP_STATUS.CONFLICT:
      return undefined;
    default:
      throw new UpstreamError(
        SERVICE,
        `Write request returned HTTP ${status}.`,
      );
  }
}

// Reaches a Brain once its identity is verified, so a client only ever serves
// the Brain it was configured for.
export async function openBrain(options: BrainOptions): Promise<BrainClient> {
  const { fetch: request = globalThis.fetch, ...settings } = options;
  const config = optionsSchema.safeParse(settings);
  if (!config.success || !isApiOrigin(config.data.apiOrigin)) {
    throw new ValidationError(
      "Nicia requires a secure API origin, a Brain address, an immutable Brain ID, and an nbk_ Brain key.",
    );
  }
  const { apiOrigin, brain, brainId, brainKey } = config.data;
  const send: BrainClient["send"] = ({
    method,
    path,
    query = {},
    headers = {},
    body,
  }) => {
    const url = new URL(
      `/v1/brains/${encodeURIComponent(brain)}${path}`,
      apiOrigin,
    );
    for (const [name, value] of Object.entries(query))
      url.searchParams.set(name, value);
    return reach(() =>
      request(url, {
        method,
        headers: {
          accept: "application/json",
          authorization: `Bearer ${brainKey}`,
          ...headers,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: "error",
        cache: "no-store",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      }),
    );
  };
  const identity = await send({ method: "GET", path: "" });
  if (identity.status !== HTTP_STATUS.OK)
    throw await unexpected(identity, "Brain identity");
  const { data } = await read(identity, brainEnvelope, "Brain identity");
  if (data.brain.id !== brainId)
    throw new UpstreamError(
      SERVICE,
      "The configured Brain ID could not be verified.",
    );
  return { send };
}
