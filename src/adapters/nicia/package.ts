import { z } from "zod";

import {
  type Fault,
  metadataSchema,
  type ResourceRef,
  SET1_VERSION,
} from "../../contracts.ts";
import { toJsonObject } from "../../domain/json.ts";
import { CORE, MODEL } from "../../domain/packages/authorities.ts";
import {
  operationId,
  WRITE_ACTIONS,
} from "../../domain/packages/descriptors.ts";
import { boundDistributionSchema } from "../../domain/packages/distribution.ts";
import { localTarget } from "../../domain/references.ts";
import { faulted, type HostPackage } from "../../engine/implementation.ts";
import {
  operation,
  type Outcome,
  referenceSchema,
  refused,
} from "../../packages/operation.ts";
import { err, ok } from "../../result.ts";
import type { Decision, Proposals } from "./proposals.ts";
import { NICIA } from "./types.ts";

// The package a Brain's scope installs: what a record and a proposal are, and
// how a change that needs review is proposed, decided and applied.

const PACKAGE = "nicia";
const PROPOSE = operationId(PACKAGE, "propose");

export const needsReview: Fault = {
  code: "forbidden",
  detail: `This Brain's policy asks for review of this write, so nothing was written. Call ${PROPOSE} with the same arguments to propose it.`,
};

const about = (description: string) => ({ $metadata: { description } });
const OPEN = { properties: {}, additionalProperties: { type: "any" } } as const;
const OBJECTS = { type: "array", items: OPEN } as const;
const served = { optional: true, access: "readonly" } as const;

const proposalArgument = {
  proposal: {
    type: "core.unpinned",
    arguments: [{ type: "Proposal" }],
    ...about("The proposal to act on."),
  },
} as const;
const proposalResult = {
  type: "core.rep",
  arguments: [{ type: "Proposal" }],
} as const;

const DISTRIBUTION = boundDistributionSchema.parse({
  package: PACKAGE,
  version: "1.0.0",
  authority: NICIA,
  imports: {
    model: { authority: MODEL, version: SET1_VERSION },
    core: { authority: CORE, version: SET1_VERSION },
  },
  beadTypes: {
    Record: {
      refines: "model.Bead",
      ...about(
        "One record of a Brain. Its ID is lowercase words joined by hyphens.",
      ),
      title: "label",
      list: ["kind", "label"],
      properties: {
        kind: {
          type: "string",
          optional: true,
          ...about("The record's kind, as the Brain's schema declares it."),
        },
        label: { type: "string", optional: true },
        fields: {
          ...OPEN,
          optional: true,
          ...about(
            "Values by field name; `body` holds the record's prose. A write states strings, numbers, booleans, null and lists of strings.",
          ),
        },
        links: {
          ...OPEN,
          optional: true,
          ...about("Record IDs by the name of a declared link."),
        },
        sources: { type: "array", items: { type: "string" }, ...served },
        evidence: { ...OBJECTS, ...served },
        undeclared: { type: "array", items: { type: "string" }, ...served },
        validity: { ...OPEN, ...served },
        verification: { ...OPEN, ...served },
        support: { ...OPEN, ...served },
        confirmed: { type: "bool", ...served },
        lastConfirmed: { ...OPEN, ...served },
        release: { ...OPEN, ...served },
        pending: { ...OPEN, ...served },
        updatedAt: { type: "string", ...served },
      },
    },
    Proposal: {
      refines: "model.Bead",
      ...about(
        "An exact edit waiting for review, against the state its record had when it was proposed. It is gone once it is applied or rejected.",
      ),
      list: ["decision", "application"],
      properties: {
        decision: {
          anyOf: [
            { const: "pending" },
            { const: "approved" },
            { const: "rejected" },
            { const: "superseded" },
          ],
          access: "readonly",
        },
        application: {
          anyOf: [
            { const: "not_applied" },
            { const: "scheduled" },
            { const: "blocked" },
            { const: "applied" },
            { const: "cancelled" },
          ],
          access: "readonly",
        },
        revision: {
          type: "string",
          access: "readonly",
          ...about("Names the exact content an approval covers."),
        },
        records: {
          ...OBJECTS,
          access: "readonly",
          ...about("Each record the edit changes, before and after."),
        },
        documents: { ...OBJECTS, ...served },
        reason: { type: "string", ...served },
        author: { ...OPEN, ...served },
        decidedBy: { ...OPEN, ...served },
        reviewUrl: { type: "string", access: "readonly" },
        createdAt: { type: "string", access: "readonly" },
      },
    },
  },
  operations: {
    propose: {
      ...about(
        "Submits one write for review instead of making it, and answers with the proposal's reference. Name exactly one of `create`, `update` and `delete`, with the arguments Core's operation of that name takes.",
      ),
      parameters: {
        create: { ...OPEN, optional: true },
        update: { ...OPEN, optional: true },
        delete: { ...OPEN, optional: true },
      },
      success: proposalArgument.proposal,
    },
    approve: {
      ...about(
        "Approves a proposal's exact content. The Brain key needs the review capability, and the Brain's policy decides whether it may approve.",
      ),
      parameters: proposalArgument,
      success: proposalResult,
    },
    reject: {
      ...about("Rejects a proposal for good."),
      parameters: {
        ...proposalArgument,
        reason: { type: "string", minLength: 1, maxLength: 1000 },
      },
      success: proposalResult,
    },
    apply: {
      ...about(
        "Applies an approved proposal. Fails if its record has changed since it was proposed.",
      ),
      parameters: proposalArgument,
      success: proposalResult,
    },
  },
});

const proposedWrite = z
  .strictObject({
    create: metadataSchema.optional(),
    update: metadataSchema.optional(),
    delete: metadataSchema.optional(),
  })
  .readonly();
const target = { proposal: referenceSchema };

const propose = operation(
  proposedWrite,
  async (context, writes) => {
    for (const action of WRITE_ACTIONS) {
      const args = writes[action];
      if (args === undefined) continue;
      const settlement = await context.propose(action, args);
      return settlement.kind === "success" ?
          ok(settlement.value)
        : err(settlement);
    }
    return refused("invalid-parameter", "There is no write to propose");
  },
  (writes) =>
    Object.keys(writes).length === 1 ?
      undefined
    : "Name exactly one of create, update and delete",
);

const decideWith =
  (proposals: Proposals) =>
  async (
    { proposal }: Readonly<{ proposal: ResourceRef }>,
    decision: Decision,
  ): Promise<Outcome> => {
    const id = localTarget(proposal);
    if (id === undefined || proposal.rev !== undefined)
      return refused(
        "invalid-parameter",
        "A proposal is named by its unpinned ID in this scope",
      );
    const decided = await proposals.decide(id, decision);
    return decided.ok ?
        ok(toJsonObject(decided.value))
      : err(faulted(decided.error));
  };

export function niciaPackage(proposals: Proposals): HostPackage {
  const decide = decideWith(proposals);
  return {
    distribution: DISTRIBUTION,
    operations: {
      propose,
      approve: operation(z.strictObject(target), (_context, args) =>
        decide(args, { kind: "approve" }),
      ),
      reject: operation(
        z.strictObject({ ...target, reason: z.string() }),
        (_context, args) =>
          decide(args, { kind: "reject", reason: args.reason }),
      ),
      apply: operation(z.strictObject(target), (_context, args) =>
        decide(args, { kind: "apply" }),
      ),
    },
  };
}
