import { z } from "zod";

import type {
  JsonValue,
  LiveResource,
  Metadata,
  ResourceRef,
} from "../../contracts.ts";
import { isInstance, refTo } from "../../domain/computed.ts";
import { isJsonObject, memberOf, valueAt } from "../../domain/json.ts";
import { type OperationContext, valueOf } from "../../engine/implementation.ts";
import { ok } from "../../result.ts";
import { childrenOf } from "../issue/dependencies.ts";
import { ISSUE } from "../issue/types.ts";
import {
  distinct,
  each,
  linkable,
  located,
  operation,
  type Outcome,
  referenceSchema,
  refused,
  shown,
} from "../operation.ts";
import { labelsOn, nameOf, targetOf } from "./invariants.ts";
import { LABEL } from "./types.ts";

// The operations over labels. Each works out its whole selection in the Call's
// transaction, and any refusal leaves every label as it was.

const RESERVED = "provides:";

async function targetsOf(
  context: OperationContext,
  references: ReadonlyArray<ResourceRef>,
): Promise<Outcome<ReadonlyArray<LiveResource>>> {
  const targets = await each(references, (reference) =>
    linkable(context, reference),
  );
  return targets.ok ? ok(distinct(targets.value)) : targets;
}

// The application of a name to a target, made if there is none.
async function apply(
  context: OperationContext,
  input: Readonly<{ target: string; name: string }>,
): Promise<Outcome> {
  const { target, name } = input;
  const existing = labelsOn(await context.view(), target).find(
    (label) => nameOf(label) === name,
  );
  if (existing !== undefined) {
    const read = await shown(context, [existing]);
    return read.ok ? ok(read.value[0] ?? null) : read;
  }
  return valueOf(
    await context.create({ ...LABEL, body: { target: refTo(target), name } }),
  );
}

async function retire(
  context: OperationContext,
  label: LiveResource,
): Promise<Outcome> {
  const deleted = valueOf(
    await context.delete({ target: { id: label.id.id } }),
  );
  return deleted.ok ?
      ok(valueAt(deleted.value, ["affected", "0"]) ?? null)
    : deleted;
}

async function retireOn(
  context: OperationContext,
  references: ReadonlyArray<ResourceRef>,
  matches: (name: string) => boolean,
): Promise<Outcome> {
  const targets = await targetsOf(context, references);
  if (!targets.ok) return targets;
  const view = await context.view();
  const selected = targets.value
    .flatMap(({ id }) => labelsOn(view, id.id))
    .filter((label) => matches(nameOf(label) ?? ""));
  return each(selected, (label) => retire(context, label));
}

const references = z.array(referenceSchema).readonly();
const names = z.array(z.string()).readonly();

export const addLabels = operation(
  z.strictObject({ refs: references, labels: names }),
  async (context, { refs, labels }) => {
    const targets = await targetsOf(context, refs);
    if (!targets.ok) return targets;
    const pairs = targets.value.flatMap(({ id }) =>
      [...new Set(labels)].map((name) => ({ target: id.id, name })),
    );
    return each(pairs, (pair) => apply(context, pair));
  },
);

const prefixProblem = (
  refs: ReadonlyArray<ResourceRef>,
  prefix: string,
): string | undefined =>
  prefix === "" ? "The prefix is empty"
  : refs.length === 0 ? "A prefix needs at least one target"
  : undefined;

export const removeLabels = operation(
  z.strictObject({
    refs: references,
    labels: names,
    prefix: z.string().optional(),
  }),
  (context, { refs, labels, prefix }) =>
    retireOn(context, refs, (name) =>
      prefix === undefined ? labels.includes(name) : name.startsWith(prefix),
    ),
  ({ refs, labels, prefix }) =>
    prefix === undefined ? undefined
    : labels.length > 0 ? "A prefix cannot be combined with exact names"
    : prefixProblem(refs, prefix),
);

export const removeLabelsByPrefix = operation(
  z.strictObject({ refs: references, prefix: z.string() }),
  (context, { refs, prefix }) =>
    retireOn(context, refs, (name) => name.startsWith(prefix)),
  ({ refs, prefix }) => prefixProblem(refs, prefix),
);

const trimmed = z.string().transform((name) => name.trim());

const nameProblem = (name: string): string | undefined =>
  name === "" ? "A label name is empty"
  : name.startsWith(RESERVED) ? `${RESERVED} labels are reserved`
  : undefined;

// An application under its new name is a new one, whose predecessor stays
// readable at its own ID.
async function rename(
  context: OperationContext,
  input: Readonly<{ label: LiveResource; name: string; merged: boolean }>,
): Promise<Outcome> {
  const { label, name, merged } = input;
  const retired = await retire(context, label);
  if (!retired.ok || merged) return retired;
  const body: Metadata = isJsonObject(label.body) ? label.body : {};
  return valueOf(
    await context.create({
      type: label.type,
      ...(label.authority === undefined ? {} : { authority: label.authority }),
      body: { ...body, name },
      ...(label.metadata === undefined ? {} : { metadata: label.metadata }),
    }),
  );
}

export const renameLabel = operation(
  z.strictObject({
    oldLabel: trimmed,
    newLabel: trimmed,
    dryRun: z.boolean().optional(),
  }),
  async (context, { oldLabel, newLabel, dryRun = false }) => {
    const view = await context.view();
    const selected = view.resources.flatMap((label) => {
      const target = view.resource(targetOf(label) ?? "");
      return (
          isInstance(view, label, LABEL) &&
            nameOf(label) === oldLabel &&
            target !== undefined &&
            isInstance(view, target, ISSUE)
        ) ?
          [
            {
              label,
              target,
              merged: labelsOn(view, target.id.id).some(
                (other) => nameOf(other) === newLabel,
              ),
            },
          ]
        : [];
    });
    const counts = {
      renamed: selected.length,
      merged: selected.filter(({ merged }) => merged).length,
    };
    if (dryRun)
      return ok({
        ...counts,
        issues: selected.map(({ target }): JsonValue => ({
          issue: refTo(target.id.id),
          title: memberOf(target.body, "title") ?? "",
        })),
      });
    const done = await each(selected, ({ label, merged }) =>
      rename(context, { label, name: newLabel, merged }),
    );
    return done.ok ? ok(counts) : done;
  },
  ({ oldLabel, newLabel }) =>
    nameProblem(oldLabel) ??
    nameProblem(newLabel) ??
    (oldLabel === newLabel ? "The two names are the same" : undefined),
);

export const propagateLabel = operation(
  z.strictObject({ parent: referenceSchema, label: trimmed }),
  async (context, { parent, label }) => {
    const found = await located(context, parent);
    if (!found.ok) return found;
    if (!isInstance(context, found.value, ISSUE))
      return refused("invalid-parameter", "The parent is not an Issue");
    const children = childrenOf(await context.view(), found.value.id.id);
    return each(children, ({ id }) =>
      apply(context, { target: id.id, name: label }),
    );
  },
  ({ label }) => nameProblem(label),
);
