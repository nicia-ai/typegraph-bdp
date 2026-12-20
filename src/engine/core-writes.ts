import {
  type Fault,
  isLive,
  type JsonValue,
  LIMITS,
  liveBodySchema,
  type LiveResource,
  type Metadata,
  metadataSchema,
  type Resource,
  resourceIdSchema,
  type ResourceState,
} from "../contracts.ts";
import {
  type CreateArguments,
  createArgumentsSchema,
  type DeleteArguments,
  deleteArgumentsSchema,
  type Edit,
  type UpdateArguments,
  updateArgumentsSchema,
} from "../contracts/calls.ts";
import type { BeadSchema } from "../contracts/model.ts";
import { applyEdit } from "../domain/edits.ts";
import { isJsonObject, toJson, toJsonObject } from "../domain/json.ts";
import type { WriteAction } from "../domain/packages/descriptors.ts";
import {
  type Definition,
  definitionOf,
  type ResolvedDefinition,
  resolveWrittenType,
  typeOf,
} from "../domain/packages/resolution.ts";
import { valueProblem } from "../domain/packages/value.ts";
import { compileFilter } from "../domain/predicate.ts";
import {
  assignedMember,
  type LinkSchemas,
} from "../domain/protected-members.ts";
import { relationshipSchemas, withComputed } from "../domain/references.ts";
import { isReservedId } from "../domain/resource-id.ts";
import {
  planTransition,
  type WriteGuards,
} from "../domain/resource-lifecycle.ts";
import { NESTING_DEPTH_ERROR, nestsTooDeep, parseWith } from "../parsing.ts";
import { err, ok, type Result } from "../result.ts";
import { retirementFault } from "./graph-policy.ts";
import { nextRevision, stateKey, type Workspace } from "./workspace.ts";

// Core's three writes over a workspace. Each works out the state it would
// leave, picks the implementation the resulting type registers, and leaves the
// generic effect for that implementation to run.

// What a write has decided. `proceed` applies the generic effect to arguments
// an implementation may have completed.
export type PlannedWrite = Readonly<{
  action: WriteAction;
  definition: Definition;
  proceed: (args: Metadata) => Promise<Result<JsonValue, Fault>>;
  // The arguments the selected implementation receives.
  arguments: Metadata;
}>;

type Origin = "caller" | "service";

const refuse = (code: Fault["code"], detail: string): Result<never, Fault> =>
  err({ code, detail });

const OPEN: BeadSchema = { kind: "any" };
const METADATA: BeadSchema = { kind: "record", properties: [], open: true };

const schemaOf = (definition: Definition): BeadSchema =>
  definition.kind === "installed" ? definition.type.schema : OPEN;

const linksOf =
  (workspace: Workspace): LinkSchemas =>
  ({ relationship }) =>
    relationshipSchemas(workspace.catalog)(relationship);

const present = (workspace: Workspace, resource: Resource): JsonValue =>
  toJsonObject(withComputed(workspace.catalog, resource));

const invalid = (detail: string): Result<never, Fault> =>
  refuse("invalid-parameter", detail);

function checkWritable(id: string): Result<string, Fault> {
  return isReservedId(id) ?
      invalid(`${id} is reserved for the service`)
    : ok(id);
}

function checkCreatable(
  definition: ResolvedDefinition,
): Result<ResolvedDefinition, Fault> {
  if (definition.kind !== "installed") return ok(definition);
  const { abstract, serviceOwned, type } = definition.type;
  if (serviceOwned)
    return refuse(
      "validation-failed",
      `Only the service creates a ${type.type}`,
    );
  return abstract ?
      refuse("validation-failed", `${type.type} is abstract`)
    : ok(definition);
}

export async function planCreate(
  workspace: Workspace,
  args: Metadata,
): Promise<Result<PlannedWrite, Fault>> {
  const parsed = parseWith(createArgumentsSchema, args);
  if (!parsed.ok) return invalid(parsed.error);
  const resolved = resolveWrittenType(workspace.catalog, parsed.value);
  if (!resolved.ok) return resolved;
  const definition = checkCreatable(resolved.value);
  if (!definition.ok) return definition;
  const id = allocateId(parsed.value.requestedId, workspace);
  if (!id.ok) return id;
  const transition = planTransition(await workspace.head(id.value), {
    kind: "create",
  });
  if (!transition.ok) return transition;
  const checked = checkAssigned(workspace, {
    definition: definition.value,
    body: parsed.value.body,
  });
  if (!checked.ok) return checked;
  return ok({
    action: "create",
    definition: definition.value,
    arguments: args,
    proceed: (final) =>
      createResource(workspace, {
        id: id.value,
        args: final,
        retired: undefined,
      }),
  });
}

function checkAssigned(
  workspace: Workspace,
  input: Readonly<{ definition: Definition; body: JsonValue | undefined }>,
): Result<undefined, Fault> {
  const { definition, body } = input;
  const assigned =
    body === undefined ? undefined : (
      assignedMember({
        schema: schemaOf(definition),
        links: linksOf(workspace),
        value: body,
      })
    );
  return assigned === undefined ?
      ok(undefined)
    : refuse(
        "validation-failed",
        `body${assigned} is written only by the service`,
      );
}

// The exact requested identity, or a fresh one beneath the requested prefix.
function allocateId(
  requested: CreateArguments["requestedId"],
  { facts }: Workspace,
): Result<string, Fault> {
  if (requested?.kind === "exact") return checkWritable(requested.value);
  const id = resourceIdSchema.safeParse(
    requested === undefined ?
      facts.mint()
    : `${requested.value}/${facts.mint()}`,
  );
  return id.success ?
      checkWritable(id.data)
    : invalid(
        `The prefix leaves no room for an allocated id within ${LIMITS.idLength} UTF-16 code units`,
      );
}

// Applies Core's creation, for a new identity or a revived one.
async function createResource(
  workspace: Workspace,
  input: Readonly<{
    id: string;
    args: Metadata;
    retired: Resource | undefined;
  }>,
): Promise<Result<JsonValue, Fault>> {
  const { id, retired } = input;
  const parsed = parseWith(createArgumentsSchema, input.args);
  if (!parsed.ok) return invalid(parsed.error);
  const { body, metadata } = parsed.value;
  const resolved = resolveWrittenType(workspace.catalog, parsed.value);
  if (!resolved.ok) return resolved;
  const definition = checkCreatable(resolved.value);
  if (!definition.ok) return definition;
  const state = completeState(workspace, {
    definition: definition.value,
    body: withDefaults(definition.value, body),
    metadata,
  });
  if (!state.ok) return state;
  const resource = nextRevision({
    id,
    prior: retired,
    state: state.value,
    facts: workspace.facts,
  });
  await workspace.stage(resource);
  return ok(present(workspace, resource));
}

// Declared creation defaults fill only the members the caller left out. An
// installed type's body is a record, so an omitted one starts empty.
function withDefaults(
  definition: ResolvedDefinition,
  body: JsonValue | undefined,
): JsonValue | undefined {
  if (definition.kind !== "installed") return body;
  const base = body ?? {};
  return isJsonObject(base) ?
      { ...Object.fromEntries(definition.type.defaults), ...base }
    : base;
}

export function completeState(
  workspace: Workspace,
  input: Readonly<{
    definition: ResolvedDefinition;
    body: JsonValue | undefined;
    metadata: Metadata | undefined;
  }>,
): Result<ResourceState, Fault> {
  const { definition, metadata } = input;
  const body = liveBodySchema.safeParse(input.body);
  if (!body.success)
    return refuse("validation-failed", "A live resource needs a body");
  const problem =
    definition.kind === "installed" ?
      valueProblem({
        schema: definition.type.schema,
        value: body.data,
        relationships: relationshipSchemas(workspace.catalog),
        at: "body",
      })
    : undefined;
  if (problem !== undefined) return refuse("validation-failed", problem);
  // A patch can nest a value deeper than any request could, and what is
  // stored must stay parseable.
  if (nestsTooDeep(JSON.stringify({ stored: { body: body.data, metadata } })))
    return refuse("validation-failed", NESTING_DEPTH_ERROR);
  const { type, authority } = typeOf(definition);
  return ok({
    type,
    ...(authority === undefined ? {} : { authority }),
    body: body.data,
    ...(metadata === undefined ? {} : { metadata }),
  });
}

// A guard tests the resource as a read in this transaction would show it.
function compileGuards(
  workspace: Pick<Workspace, "catalog">,
  args: Pick<UpdateArguments, "ifRevision" | "precondition">,
): Result<WriteGuards, Fault> {
  const { ifRevision, precondition } = args;
  if (precondition === undefined) return ok({ ifRevision });
  const test = compileFilter(workspace.catalog, precondition);
  return test.ok ?
      ok({
        ifRevision,
        precondition: (resource) =>
          test.value(withComputed(workspace.catalog, resource)),
      })
    : invalid(test.error.detail ?? "Invalid precondition");
}

export async function planUpdate(
  workspace: Workspace,
  args: Metadata,
): Promise<Result<PlannedWrite, Fault>> {
  const parsed = parseWith(updateArgumentsSchema, args);
  if (!parsed.ok) return invalid(parsed.error);
  const update = parsed.value;
  const id = checkWritable(update.target.id);
  if (!id.ok) return id;
  const guards = compileGuards(workspace, update);
  if (!guards.ok) return guards;
  const transition = planTransition(await workspace.head(id.value), {
    kind: "update",
    guards: guards.value,
    absent:
      update.upsert !== true ? "refuse"
      : update.ifAbsent === true ? "require"
      : "upsert",
  });
  if (!transition.ok) return transition;
  const { value: next } = transition;
  if (next.kind === "create" || next.kind === "revive")
    return planUpsert(workspace, {
      update,
      id: id.value,
      retired: next.kind === "revive" ? next.retired : undefined,
    });
  if (next.kind !== "update") return invalid("An update cannot retire");
  const { current } = next;
  const definition = writtenDefinition(workspace, { current, update });
  if (!definition.ok) return definition;
  // Edits are checked as the caller wrote them, before an implementation can
  // complete them with members only the service writes.
  const checked = editedState(workspace, {
    update,
    current,
    definition: definition.value,
    origin: "caller",
  });
  if (!checked.ok) return checked;
  return ok({
    action: "update",
    definition: definition.value,
    arguments: args,
    proceed: async (final) => {
      const supplied = parseWith(updateArgumentsSchema, final);
      if (!supplied.ok) return invalid(supplied.error);
      return updateResource(workspace, {
        update: supplied.value,
        id: id.value,
      });
    },
  });
}

function planUpsert(
  workspace: Workspace,
  input: Readonly<{
    update: UpdateArguments;
    id: string;
    retired: Resource | undefined;
  }>,
): Result<PlannedWrite, Fault> {
  const { update, id, retired } = input;
  if (update.type === undefined || update.type === null)
    return refuse("validation-failed", "An upsert that creates needs a type");
  const body = freshValue(update.body);
  if (!body.ok) return body;
  const metadata = freshValue(update.metadata);
  if (!metadata.ok) return metadata;
  const args = toJsonObject({
    type: update.type,
    authority: update.authority,
    body: body.value,
    metadata: metadata.value,
    requestedId: { kind: "exact", value: id },
  });
  const resolved = resolveWrittenType(workspace.catalog, {
    type: update.type,
    authority: update.authority,
  });
  if (!resolved.ok) return resolved;
  const definition = checkCreatable(resolved.value);
  if (!definition.ok) return definition;
  const checked = checkAssigned(workspace, {
    definition: definition.value,
    body: body.value,
  });
  if (!checked.ok) return checked;
  return ok({
    action: "create",
    definition: definition.value,
    arguments: args,
    proceed: (final) => createResource(workspace, { id, args: final, retired }),
  });
}

// What an edit produces where there is nothing to edit.
function freshValue(
  edit: Edit | undefined,
): Result<JsonValue | undefined, Fault> {
  if (edit === undefined) return ok(undefined);
  return edit.kind === "jsonpatch" ?
      refuse("validation-failed", "A JSON Patch needs a live resource")
    : ok(edit.value);
}

// A name compared literally with the stored one keeps its authority. Any other
// name, or a supplied authority, is resolved.
function writtenDefinition(
  workspace: Workspace,
  input: Readonly<{ current: LiveResource; update: UpdateArguments }>,
): Result<ResolvedDefinition, Fault> {
  const { current, update } = input;
  const { type = current.type, authority } = update;
  if (type === null)
    return refuse("validation-failed", "A live resource needs a type");
  if (type === current.type && authority === undefined) {
    const kept = definitionOf(workspace.catalog, {
      type,
      ...(current.authority === undefined ?
        {}
      : { authority: current.authority }),
    });
    return kept.kind === "missing" ?
        refuse(
          "validation-failed",
          `${type} is no longer installed, so the resource can only be deleted or retyped`,
        )
      : ok(kept);
  }
  const resolved = resolveWrittenType(workspace.catalog, { type, authority });
  return resolved.ok ? checkCreatable(resolved.value) : resolved;
}

function editedState(
  workspace: Workspace,
  input: Readonly<{
    update: UpdateArguments;
    current: LiveResource;
    definition: ResolvedDefinition;
    origin: Origin;
  }>,
): Result<
  Readonly<{ body: JsonValue; metadata: Metadata | undefined }>,
  Fault
> {
  const { update, current, definition, origin } = input;
  const links = linksOf(workspace);
  const body =
    update.body === undefined ?
      ok(current.body)
    : applyEdit({
        edit: update.body,
        current: current.body,
        absentMerges: false,
        schema: schemaOf(definition),
        links,
        origin,
      });
  if (!body.ok) return body;
  if (update.metadata === undefined)
    return ok({ body: body.value, metadata: current.metadata });
  const metadata = applyEdit({
    edit: update.metadata,
    current: current.metadata,
    absentMerges: true,
    schema: METADATA,
    links,
    origin,
  });
  if (!metadata.ok) return metadata;
  const record = metadataSchema.safeParse(metadata.value);
  return record.success ?
      ok({ body: body.value, metadata: record.data })
    : refuse("validation-failed", "Metadata must be an object");
}

// Applies Core's update to the live resource. A state equal to the current one
// mints no revision.
async function updateResource(
  workspace: Workspace,
  input: Readonly<{ update: UpdateArguments; id: string }>,
): Promise<Result<JsonValue, Fault>> {
  const { update, id } = input;
  const current = await workspace.head(id);
  if (current === undefined || !isLive(current))
    return err({ code: "resource-not-found" });
  const definition = writtenDefinition(workspace, { current, update });
  if (!definition.ok) return definition;
  const edited = editedState(workspace, {
    update,
    current,
    definition: definition.value,
    origin: "service",
  });
  if (!edited.ok) return edited;
  const state = completeState(workspace, {
    definition: definition.value,
    ...edited.value,
  });
  if (!state.ok) return state;
  if (stateKey(state.value) === stateKey(current))
    return ok(present(workspace, current));
  const resource = nextRevision({
    id,
    prior: current,
    state: state.value,
    facts: workspace.facts,
  });
  await workspace.stage(resource);
  return ok(present(workspace, resource));
}

export async function planDelete(
  workspace: Workspace,
  args: Metadata,
): Promise<Result<PlannedWrite, Fault>> {
  const parsed = parseWith(deleteArgumentsSchema, args);
  if (!parsed.ok) return invalid(parsed.error);
  const id = checkWritable(parsed.value.target.id);
  if (!id.ok) return id;
  const guards = compileGuards(workspace, parsed.value);
  if (!guards.ok) return guards;
  const transition = planTransition(await workspace.head(id.value), {
    kind: "delete",
    guards: guards.value,
  });
  if (!transition.ok) return transition;
  if (transition.value.kind !== "retire")
    return invalid("A deletion needs a live resource");
  const { current } = transition.value;
  return ok({
    action: "delete",
    definition: definitionOf(workspace.catalog, current),
    arguments: args,
    proceed: (final) => {
      const supplied = parseWith(deleteArgumentsSchema, final);
      return supplied.ok ?
          retireResource(workspace, { current, args: supplied.value })
        : Promise.resolve(invalid(supplied.error));
    },
  });
}

// No installed package declares dependents, so a deletion affects its target
// alone and never needs consent to cascade.
async function retireResource(
  workspace: Workspace,
  input: Readonly<{ current: LiveResource; args: DeleteArguments }>,
): Promise<Result<JsonValue, Fault>> {
  const { current, args } = input;
  const { id } = current.id;
  const fault = await retirementFault(workspace, id);
  if (fault !== undefined) return err(fault);
  const dryRun = args.dryRun === true;
  if (dryRun) return ok({ affected: [{ id }], cascadeRequired: false, dryRun });
  const tombstone = nextRevision({
    id,
    prior: current,
    state: "retired",
    facts: workspace.facts,
  });
  await workspace.stage(tombstone);
  return ok({
    affected: [toJson(tombstone.id) ?? null],
    cascadeRequired: false,
    dryRun,
  });
}
