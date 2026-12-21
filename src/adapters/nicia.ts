import { z } from "zod";

import { HTTP_STATUS, resourceSchema } from "../contracts.ts";
import { install, type Offer } from "../engine/installation.ts";
import {
  AppError,
  guardUpstream,
  UpstreamError,
  ValidationError,
} from "../errors.ts";
import { parseJsonWith } from "../parsing.ts";
import { err, ok } from "../result.ts";
import type { BdpStore } from "../store.ts";

const SERVICE = "Nicia Brain API";
const READ_TIMEOUT_MS = 15_000;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

const brainAddress = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[^/\s]+$/u)
  .refine((value) => value.isWellFormed() && value !== "." && value !== "..");

const niciaOptionsSchema = z
  .strictObject({
    apiOrigin: z.url().transform((value) => new URL(value)),
    brain: brainAddress,
    brainId: brainAddress,
    brainKey: z.string().regex(/^nbk_[a-zA-Z0-9_-]+$/u),
  })
  .readonly();

// Public Brain GET /v1/brains/{handle}/records/{recordId}, as served to a
// Brain key. Nested governance objects are relayed as JSON for Nicia clients.
const niciaRecordId = z
  .string()
  .max(509)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u);
const jsonObject = z.record(z.string(), z.json()).readonly();
const niciaRecord = z
  .strictObject({
    id: niciaRecordId,
    kind: z
      .string()
      .max(64)
      .regex(/^[a-z][a-z0-9_]*$/u)
      .optional(),
    label: z.string().optional(),
    fields: jsonObject,
    links: z
      .record(z.string(), z.array(niciaRecordId).readonly())
      .readonly()
      .optional(),
    sources: z.array(z.string()).readonly().optional(),
    evidence: z.array(jsonObject).readonly().optional(),
    undeclared: z.array(z.string()).readonly().optional(),
    validity: jsonObject.optional(),
    verification: jsonObject.optional(),
    support: jsonObject.optional(),
    confirmed: z.boolean().optional(),
    lastConfirmed: jsonObject.optional(),
    release: z
      .strictObject({ number: z.int().positive() })
      .readonly()
      .optional(),
    pending: z
      .strictObject({ source: z.string().min(1), snapshot: z.string().min(1) })
      .readonly()
      .optional(),
    token: z.string().min(1),
    updatedAt: z.iso.datetime(),
  })
  .readonly();

const niciaWarning = z
  .strictObject({
    kind: z.enum([
      "processing",
      "access_scoped",
      "truncated",
      "staged_pending",
      "contested",
      "answer_not_current",
      "evidence_moved",
      "outdated_values",
      "import_processing",
      "historical_annotations_unavailable",
    ]),
    count: z.int().nonnegative().optional(),
    detail: z.string().optional(),
    subject: niciaRecordId.optional(),
    predicate: z.string().optional(),
  })
  .readonly();

const niciaPointRead = z
  .strictObject({
    record: niciaRecord,
    receipt: z.string().min(1),
    staged: z.int().nonnegative().nullable(),
    warnings: z.array(niciaWarning).readonly(),
  })
  .readonly();

const niciaBrainIdentity = z
  .strictObject({
    brain: z
      .strictObject({
        id: brainAddress,
        generation: z.string().min(1),
        handle: brainAddress,
        name: z.string(),
        purpose: z.string().optional(),
        schema: z.string(),
        mode: z.enum(["reviewed", "trivial", "open", "unrestricted"]),
        metadata: jsonObject,
        documentCount: z.int().nonnegative().optional(),
        recordCount: z.int().nonnegative().optional(),
        createdAt: z.iso.datetime(),
        updatedAt: z.iso.datetime().optional(),
      })
      .readonly(),
  })
  .readonly();

const niciaPointEnvelope = z.strictObject({ data: niciaPointRead }).readonly();
const niciaBrainEnvelope = z
  .strictObject({ data: niciaBrainIdentity })
  .readonly();

type NiciaOptions = Readonly<{
  apiOrigin: string;
  brain: string;
  // The immutable ID the Brain address must resolve to before any record is served.
  brainId: string;
  brainKey: string;
  fetch?: typeof globalThis.fetch;
}>;

// A Brain key reads one record by its address. The API has no bounded walk over
// every record, so this scope cannot offer List, which BDP requires.
const OFFER = {
  revisionModel: "unversioned",
  calls: "none",
  idempotency: false,
} as const satisfies Offer;
const CAPABILITIES = {
  scope: {
    storageClasses: ["durable"],
    revisionModel: "unversioned",
    idModel: "reusable",
  },
  basis: { show: {}, types: {}, operations: {} },
} as const;

function isApiOrigin(url: URL): boolean {
  const secure =
    url.protocol === "https:" ||
    (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname));
  return secure && url.href === `${url.origin}/`;
}

async function readUpstream<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await guardUpstream(SERVICE, operation);
  } catch (cause) {
    throw new UpstreamError(SERVICE, "Request failed.", { cause });
  }
}

// Opens a Brain once its identity is verified, so every store serves the Brain
// it was configured for.
export async function openNiciaStore(options: NiciaOptions): Promise<BdpStore> {
  const config = niciaOptionsSchema.safeParse({
    apiOrigin: options.apiOrigin,
    brain: options.brain,
    brainId: options.brainId,
    brainKey: options.brainKey,
  });
  if (!config.success || !isApiOrigin(config.data.apiOrigin)) {
    throw new ValidationError(
      "Nicia requires a secure API origin, a Brain address, an immutable Brain ID, and an nbk_ Brain key.",
    );
  }

  const { apiOrigin, brain, brainId, brainKey } = config.data;
  const path = `/v1/brains/${encodeURIComponent(brain)}`;
  const request = options.fetch ?? globalThis.fetch;
  const read = async (route: string): Promise<Response> => {
    const response = await readUpstream(() =>
      request(new URL(route, apiOrigin), {
        method: "GET",
        headers: {
          accept: "application/json",
          authorization: `Bearer ${brainKey}`,
        },
        redirect: "error",
        cache: "no-store",
        signal: AbortSignal.timeout(READ_TIMEOUT_MS),
      }),
    );
    if (response.status !== HTTP_STATUS.OK) {
      await response.body?.cancel().catch(() => undefined);
    }
    return response;
  };
  const identity = await read(path);
  if (identity.status !== HTTP_STATUS.OK) {
    throw new UpstreamError(
      SERVICE,
      `Brain identity request returned HTTP ${identity.status}.`,
    );
  }
  const brainIdentity = parseJsonWith(
    await readUpstream(() => identity.text()),
    niciaBrainEnvelope,
  );
  if (!brainIdentity.ok)
    throw new UpstreamError(
      SERVICE,
      `Brain identity response was not understood: ${brainIdentity.error}`,
    );
  if (brainIdentity.value.data.brain.id !== brainId) {
    throw new UpstreamError(
      SERVICE,
      "The configured Brain ID could not be verified.",
    );
  }
  const { catalog, descriptors } = install({ offer: OFFER });
  return {
    catalog,
    descriptors,
    capabilities: CAPABILITIES,
    revisionModel: "unversioned",
    async get({ id }) {
      const descriptor = descriptors.find((item) => item.id.id === id);
      if (descriptor !== undefined) return ok(descriptor);
      const recordId = niciaRecordId.safeParse(id);
      if (!recordId.success) return err({ code: "resource-not-found" });

      const response = await read(`${path}/records/${recordId.data}`);
      if (response.status === HTTP_STATUS.NOT_FOUND)
        return err({ code: "resource-not-found" });
      if (response.status === HTTP_STATUS.CONFLICT) {
        throw new UpstreamError(
          SERVICE,
          "This address matches multiple Brain records.",
        );
      }
      if (response.status !== HTTP_STATUS.OK) {
        throw new UpstreamError(
          SERVICE,
          `Record request returned HTTP ${response.status}.`,
        );
      }

      const parsed = parseJsonWith(
        await readUpstream(() => response.text()),
        niciaPointEnvelope,
      );
      if (!parsed.ok)
        throw new UpstreamError(
          SERVICE,
          `Record response was not understood: ${parsed.error}`,
        );
      if (parsed.value.data.record.id !== id) {
        throw new UpstreamError(
          SERVICE,
          "Record response did not match the requested representation.",
        );
      }
      const { id: _id, token: _token, ...body } = parsed.value.data.record;
      const { receipt, staged, warnings } = parsed.value.data;
      const resource = resourceSchema.safeParse({
        id: { id },
        type: "nicia/record",
        body,
        metadata: { nicia: { receipt, staged, warnings } },
      });
      if (!resource.success) {
        throw new AppError(
          "internal",
          "The Brain record could not be projected.",
        );
      }
      return ok(resource.data);
    },
  };
}
