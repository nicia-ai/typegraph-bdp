import { z } from "zod";

import {
  isLive,
  type JsonValue,
  type LiveResource,
  type Metadata,
} from "../../contracts.ts";
import { isInstance, refTo } from "../../domain/computed.ts";
import { isJsonArray, memberOf, valueAt } from "../../domain/json.ts";
import { localTarget } from "../../domain/references.ts";
import { type OperationContext, valueOf } from "../../engine/implementation.ts";
import { ok } from "../../result.ts";
import {
  failed,
  linkable,
  located,
  operation,
  type Outcome,
  reached,
  referenceSchema,
  refused,
} from "../operation.ts";
import {
  EXTERNAL_SOURCES,
  PARENT,
  parentsIn,
  REFERENCES,
  referencesIn,
  REQUIREMENTS,
  SUBJECT_TO,
  SUCCESSOR,
  successorsIn,
} from "./links.ts";
import { CONSTRAINT, MEMORY } from "./types.ts";
import { viewOf } from "./views.ts";

// The operations that change memories. Each changes the one memory that stores
// the link, through Core's own update.

const change = async (
  context: OperationContext,
  { id }: LiveResource,
  members: Metadata,
): Promise<Outcome> =>
  valueOf(
    await context.update({
      target: { id: id.id },
      body: { kind: "merge", value: members },
    }),
  );

// Adds a reference to a stored set. One already there changes nothing.
function insert(
  context: OperationContext,
  input: Readonly<{
    owner: LiveResource;
    property: string;
    target: LiveResource;
  }>,
): Promise<Outcome> {
  const { owner, property, target } = input;
  const held = memberOf(owner.body, property);
  const known = referencesIn(owner, property).some(
    (reference) =>
      reference.rev === undefined && localTarget(reference) === target.id.id,
  );
  const set: ReadonlyArray<JsonValue> = isJsonArray(held) ? held : [];
  return change(context, owner, {
    ...(known ? {} : { [property]: [...set, refTo(target.id.id)] }),
  });
}

const isSame = (left: LiveResource, right: LiveResource): boolean =>
  left.id.id === right.id.id;

export const createReference = operation(
  z.strictObject({ source: referenceSchema, referent: referenceSchema }),
  async (context, { source, referent }) => {
    const from = await located(context, source);
    if (!from.ok) return from;
    const to = await located(context, referent);
    if (!to.ok) return to;
    if (isSame(from.value, to.value)) return failed("self-link");
    const stores = isInstance(context, from.value, MEMORY);
    if (!stores && !isInstance(context, to.value, MEMORY))
      return failed("ineligible-endpoints");
    // A pin guards the memory that changes. The other end is only linked to.
    const other = await linkable(context, stores ? referent : source);
    if (!other.ok) return other;
    return insert(context, {
      owner: stores ? from.value : to.value,
      property: stores ? REFERENCES : EXTERNAL_SOURCES,
      target: other.value,
    });
  },
);

export const supersedeMemory = operation(
  z.strictObject({ old: referenceSchema, new: referenceSchema }),
  async (context, args) => {
    const old = await located(context, args.old);
    if (!old.ok) return old;
    const replacement = await linkable(context, args.new);
    if (!replacement.ok) return replacement;
    if (
      !isInstance(context, old.value, MEMORY) ||
      !isInstance(context, replacement.value, MEMORY)
    )
      return failed("ineligible-endpoint");
    if (memberOf(old.value.body, SUCCESSOR) !== undefined)
      return failed("existing-successor");
    const later = reached(
      replacement.value,
      successorsIn(await context.view()),
    );
    if ([replacement.value, ...later].some((item) => isSame(item, old.value)))
      return failed("would-cycle");
    return change(context, old.value, {
      [SUCCESSOR]: refTo(replacement.value.id.id),
    });
  },
);

export const createRequires = operation(
  z.strictObject({ dependent: referenceSchema, dependency: referenceSchema }),
  async (context, args) => {
    const dependent = await located(context, args.dependent);
    if (!dependent.ok) return dependent;
    const dependency = await linkable(context, args.dependency);
    if (!dependency.ok) return dependency;
    if (
      !isInstance(context, dependent.value, CONSTRAINT) ||
      !isInstance(context, dependency.value, CONSTRAINT)
    )
      return failed("ineligible-endpoints");
    if (isSame(dependent.value, dependency.value)) return failed("self-link");
    return insert(context, {
      owner: dependent.value,
      property: REQUIREMENTS,
      target: dependency.value,
    });
  },
);

export const createSubrequirement = operation(
  z.strictObject({ parent: referenceSchema, child: referenceSchema }),
  async (context, args) => {
    const child = await located(context, args.child);
    if (!child.ok) return child;
    const parent = await linkable(context, args.parent);
    if (!parent.ok) return parent;
    if (
      !isInstance(context, child.value, CONSTRAINT) ||
      !isInstance(context, parent.value, CONSTRAINT)
    )
      return failed("ineligible-endpoints");
    if (memberOf(child.value.body, PARENT) !== undefined)
      return failed("existing-parent");
    const above = reached(parent.value, parentsIn(await context.view()));
    if ([parent.value, ...above].some((item) => isSame(item, child.value)))
      return failed("would-cycle");
    return change(context, child.value, {
      [PARENT]: refTo(parent.value.id.id),
    });
  },
);

// Governance is declared from a Memory, so no other type can own the link.
export const createSubjectTo = operation(
  z.strictObject({ subject: referenceSchema, constraint: referenceSchema }),
  async (context, args) => {
    const subject = await located(context, args.subject);
    if (!subject.ok) return subject;
    const constraint = await linkable(context, args.constraint);
    if (!constraint.ok) return constraint;
    if (!isInstance(context, constraint.value, CONSTRAINT))
      return failed("ineligible-target");
    if (isSame(subject.value, constraint.value)) return failed("self-link");
    if (!isInstance(context, subject.value, MEMORY))
      return failed("ownership-unsupported");
    return insert(context, {
      owner: subject.value,
      property: SUBJECT_TO,
      target: constraint.value,
    });
  },
);

// Writes a memory at its key, keeping whatever members were not given. An
// existing one keeps its own type.
export const remember = operation(
  z.strictObject({
    title: z.string(),
    key: referenceSchema.optional(),
    body: z.string().optional(),
  }),
  async (context, { title, key, body }) => {
    const members = { title, ...(body === undefined ? {} : { body }) };
    const fresh = { ...MEMORY, body: { body: "", ...members } };
    if (key === undefined) return viewOf(valueOf(await context.create(fresh)));
    const id = localTarget(key);
    const held = id === undefined ? undefined : await context.read(id);
    if (held !== undefined && isLive(held)) {
      const memory = await located(context, key);
      if (!memory.ok) return memory;
      if (!isInstance(context, memory.value, MEMORY))
        return refused("invalid-parameter", "The key names no Memory");
      return viewOf(await change(context, memory.value, members));
    }
    // A pin can only guard a memory that is there.
    if (id === undefined || key.rev !== undefined) {
      const missing = await located(context, key);
      return missing.ok ?
          refused("invalid-parameter", "The key cannot be created")
        : missing;
    }
    return viewOf(
      valueOf(
        await context.update({
          ...fresh,
          target: { id },
          upsert: true,
          ifAbsent: true,
          body: { kind: "merge", value: fresh.body },
        }),
      ),
    );
  },
);

// Forgetting what is already forgotten answers with the same tombstone.
export const forget = operation(
  z.strictObject({ key: referenceSchema }),
  async (context, { key }) => {
    const id = localTarget(key);
    const held = id === undefined ? undefined : await context.read(id);
    if (
      held !== undefined &&
      !isLive(held) &&
      isInstance(context, held, MEMORY) &&
      (key.rev === undefined || key.rev === held.id.rev)
    )
      return ok(held.id.rev ?? "");
    const memory = await located(context, key);
    if (!memory.ok) return memory;
    if (!isInstance(context, memory.value, MEMORY))
      return refused("invalid-parameter", "The key names no Memory");
    const deleted = valueOf(
      await context.delete({ target: { id: memory.value.id.id } }),
    );
    return deleted.ok ?
        ok(valueAt(deleted.value, ["affected", "0", "rev"]) ?? "")
      : deleted;
  },
);
