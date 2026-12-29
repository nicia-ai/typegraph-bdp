import { randomUUID } from "node:crypto";

import { asNodeId } from "@nicia-ai/typegraph";
import { z } from "zod";

import { type Fault, type Resource, resourceSchema } from "../../contracts.ts";
import { epochSchema } from "../../contracts/transfer.ts";
import { toJson } from "../../domain/json.ts";
import type { Descriptor } from "../../domain/packages/descriptors.ts";
import type { Installation } from "../../engine/installation.ts";
import { ValidationError } from "../../errors.ts";
import {
  type ArchivedDescriptor,
  compositeId,
  descriptorProps,
  type GraphTransaction,
  nodeProps,
  type ScopeState,
  stateId,
  stateProps,
} from "../../graph.ts";
import { parseJsonWith } from "../../parsing.ts";
import { err, ok, requireDefined, type Result } from "../../result.ts";

// The one row every transaction starts from, and the descriptors a scope has
// served. Opening a scope records what it installs now.

const definitionsSchema = z.record(z.string(), z.string()).readonly();

export async function scopeState(tx: GraphTransaction): Promise<ScopeState> {
  return nodeProps(
    stateProps,
    requireDefined(
      await tx.nodes.BdpScopeState.getById(stateId),
      "BDP scope state missing",
    ),
  );
}

// Names this dataset wherever it is served.
export const scopeIdentity = ({ scope }: ScopeState): string =>
  `urn:uuid:${scope}`;

// Publishes a commit: every snapshot taken afterwards includes the ordinal.
export async function advanceScope(
  tx: GraphTransaction,
  ordinal: number,
): Promise<void> {
  await tx.nodes.BdpScopeState.update(stateId, { ordinal });
}

// Creates the scope on first use and records its installation. An authority
// means one thing for good, so a different definition under it is refused.
export async function openScope(
  tx: GraphTransaction,
  { catalog }: Installation,
): Promise<ScopeState> {
  const installed = Object.fromEntries(catalog.definitions);
  if ((await tx.nodes.BdpScopeState.getById(stateId)) === undefined)
    await tx.nodes.BdpScopeState.create(
      {
        key: randomUUID(),
        scope: randomUUID(),
        epoch: epochSchema.parse(randomUUID()),
        ordinal: 0,
        catalog: catalog.digest,
        definitions: JSON.stringify(installed),
      },
      { id: stateId },
    );
  else {
    const known = parseJsonWith(
      (await scopeState(tx)).definitions,
      definitionsSchema,
    );
    if (!known.ok) throw new ValidationError(known.error);
    const changed = Object.entries(installed).find(
      ([authority, definition]) =>
        (known.value[authority] ?? definition) !== definition,
    );
    if (changed !== undefined)
      throw new ValidationError(
        `The scope already holds a different definition of ${changed[0]}`,
      );
    await tx.nodes.BdpScopeState.update(stateId, {
      catalog: catalog.digest,
      definitions: JSON.stringify({ ...known.value, ...installed }),
    });
  }
  for (const descriptor of catalog.descriptors) await archive(tx, descriptor);
  return scopeState(tx);
}

async function archive(
  tx: GraphTransaction,
  descriptor: Descriptor,
): Promise<void> {
  const { id, rev } = descriptor.id;
  const node = asNodeId<typeof ArchivedDescriptor>(compositeId(id, rev));
  if ((await tx.nodes.BdpDescriptor.getById(node)) !== undefined) return;
  await tx.nodes.BdpDescriptor.create(
    {
      resourceId: id,
      sequence: (await archivedRevisions(tx, id)).length + 1,
      representation: JSON.stringify(toJson(descriptor)),
    },
    { id: node },
  );
}

// Every revision of a descriptor this scope has served, oldest first.
export async function archivedRevisions(
  tx: GraphTransaction,
  id: string,
): Promise<ReadonlyArray<Resource>> {
  const nodes = await tx.nodes.BdpDescriptor.find({
    where: (row) => row.resourceId.eq(id),
  });
  return nodes
    .map((node) => nodeProps(descriptorProps, node))
    .toSorted((left, right) => left.sequence - right.sequence)
    .map(({ representation }) => parseStored(representation));
}

export function parseStored(representation: string): Resource {
  const parsed = parseJsonWith(representation, resourceSchema);
  return requireDefined(
    parsed.ok ? parsed.value : undefined,
    "A stored representation is invalid",
  );
}

// A process that opened the scope under other packages must not write to it.
export function checkCatalog(
  state: ScopeState,
  { catalog }: Installation,
): Result<ScopeState, Fault> {
  return state.catalog === catalog.digest ?
      ok(state)
    : err({
        code: "temporarily-unavailable",
        detail: "Another process has changed the installed packages",
      });
}
