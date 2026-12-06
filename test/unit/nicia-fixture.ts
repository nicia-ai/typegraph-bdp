import { resourceIdSchema } from "../../src/contracts.ts";

const apiOrigin = "https://api.example.test";
export const brainKey = "nbk_test_acme_key";
export const id = resourceIdSchema.parse("discount-policy");
export const timestamp = "2026-12-02T12:30:00.000Z";
export const brainUrl = `${apiOrigin}/v1/brains/tenant%3Aacme`;
export const pointUrl = `${brainUrl}/records/discount-policy`;
const brainId = "immutable-brain-id";
export const options = { apiOrigin, brain: "tenant:acme", brainId, brainKey };

// The Brain identity the configured address resolves to.
export function identityReply(resolved = brainId): Response {
  return Response.json({
    data: {
      brain: {
        id: resolved,
        generation: "immutable-generation",
        handle: options.brain,
        name: "Acme",
        schema: "nicia-base",
        mode: "reviewed",
        metadata: {},
        createdAt: timestamp,
      },
    },
  });
}

type PolicyRead = Readonly<{
  record: Readonly<{
    id: string;
    kind: string;
    label: string;
    fields: Readonly<{
      body: string;
      tiers: ReadonlyArray<Readonly<{ threshold: number; standard: boolean }>>;
    }>;
    evidence: ReadonlyArray<unknown>;
    validity: Readonly<Record<string, unknown>>;
    confirmed: boolean;
    release: Readonly<{ number: number }>;
    token: string;
    updatedAt: string;
  }>;
  receipt: string;
  staged: number;
  warnings: ReadonlyArray<unknown>;
}>;

// A Brain point-read response for the discount policy record.
export function policy(body: string, index: number): PolicyRead {
  return {
    record: {
      id,
      kind: "rule",
      label: "Discount policy",
      fields: { body, tiers: [{ threshold: 100, standard: true }] },
      evidence: [
        { document: { id: "policy-handbook" }, anchor: "§ Discounts" },
      ],
      validity: {
        state: "needs_review",
        reasons: [{ kind: "source_withdrawn" }],
      },
      confirmed: false,
      release: { number: 1 },
      token: `concurrency-token-${String(index)}`,
      updatedAt: timestamp,
    },
    receipt: `read-${String(index)}`,
    staged: 1,
    warnings: [{ kind: "staged_pending", count: 1 }],
  };
}
