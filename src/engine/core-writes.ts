import {
  type Fault,
  isLive,
  isNameSegment,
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
  type Edit,
  type UpdateArguments,
  updateArgumentsSchema,
} from "../contracts/calls.ts";
import type { BeadSchema } from "../contracts/model.ts";
import { applyEdit, type Author } from "../domain/edits.ts";
import { invalid, refuse } from "../domain/fault.ts";
import { isJsonObject, toJsonObject } from "../domain/json.ts";
import { isAlias } from "../domain/packages/authorities.ts";
import type { Catalog } from "../domain/packages/catalog.ts";
import { withDefaults } from "../domain/packages/defaults.ts";
import type { WriteAction } from "../domain/packages/descriptors.ts";
import {
  type Definition,
  definitionOf,
  type ResolvedDefinition,
  resolveWrittenType,
  typeOf,
} from "../domain/packages/resolution.ts";
import { valueProblem } from "../domain/packages/value.ts";
import {
  assignedMember,
  transitionProblem,
} from "../domain/protected-members.ts";
import { localized } from "../domain/references.ts";
import { isReservedId } from "../domain/resource-id.ts";
import { planTransition } from "../domain/resource-lifecycle.ts";
import { NESTING_DEPTH_ERROR, nestsTooDeep, parseWith } from "../parsing.ts";
import { err, ok, type Result } from "../result.ts";
import { graphProblem } from "./graph-policy.ts";
import { compileGuards } from "./guards.ts";
import { nextState, stateKey, type Workspace } from "./workspace.ts";

// Core's three writes over a workspace. Each works out the state it would
// leave, picks the implementation the resulting type registers, and leaves the
// generic effect for that implementation to run.

// What a write has decided. `proceed` applies the generic effect to arguments
// an implementation may have completed.
export type PlannedWrite = Readonly<{
  action: WriteAction;
  definition: Definition;
  proceed: (
    args: Metadata,
    writing?: Writing,
  ) => Promise<Result<JsonValue, Fault>>;
  // The live resource an update edits, and the body the write would leave.
  current?: LiveResource;
  body?: JsonValue | undefined;
  // The arguments the selected implementation receives.
  arguments: Metadata;
}>;

// Who completed a write, and what joins the provenance of the revision it
// mints.
type Writing = Readonly<{
  author: Exclude<Author, "caller">;
  recorded?: Metadata | undefined;
}>;

const OPEN: BeadSchema = { kind: "any" };
const METADATA: BeadSchema = { kind: "record", properties: [], open: true };

const schemaOf = (definition: Definition): BeadSchema =>
  definition.kind === "installed" ? definition.type.schema : OPEN;

// What a write replies with. State that cannot be shown is refused for whatever
// the graph check finds in it, as the commit would be.
async function present(
  workspace: Workspace,
  resource: Resource,
): Promise<Result<JsonValue, Fault>> {
  const shown = await workspace.present(resource);
  if (shown.ok) return ok(toJsonObject(shown.value));
  const problem = await graphProblem(workspace);
  return err(problem?.fault ?? shown.error);
}

async function stageAndPresent(
  workspace: Workspace,
  resource: Resource,
): Promise<Result<JsonValue, Fault>> {
  const kept = await workspace.stage(resource);
  return kept.ok ? present(workspace, kept.value) : kept;
}

export function checkWritable(id: string): Result<string, Fault> {
  return isReservedId(id) ?
      invalid(`${id} is reserved for the service`)
    : ok(id);
}

// The type a written name means, where a resource here can newly take it.
function newDefinition(
  { catalog, model }: Workspace,
  written: Readonly<{ type: string; authority?: string | null | undefined }>,
): Result<ResolvedDefinition, Fault> {
  const resolved = resolveWrittenType(catalog, written);
  if (!resolved.ok) return resolved;
  if (resolved.value.kind !== "installed")
    return model.adHoc ? resolved : (
        refuse(
          "capability-not-supported",
          "This scope takes only resources of its installed types",
        )
      );
  const { abstract, serviceOwned, type } = resolved.value.type;
  if (serviceOwned)
    return refuse(
      "validation-failed",
      `Only the service creates a ${type.type}`,
    );
  if (abstract) return refuse("validation-failed", `${type.type} is abstract`);
  return isAlias(type) && !model.aliases ?
      refuse("capability-not-supported", "This scope keeps no aliases")
    : resolved;
}

export async function planCreate(
  workspace: Workspace,
  args: Metadata,
): Promise<Result<PlannedWrite, Fault>> {
  const parsed = parseWith(createArgumentsSchema, args);
  if (!parsed.ok) return invalid(parsed.error);
  const definition = newDefinition(workspace, parsed.value);
  if (!definition.ok) return definition;
  const id = allocateId(workspace, {
    requested: parsed.value.requestedId,
    prefix: workspace.model.prefixFor?.(typeOf(definition.value)),
  });
  if (!id.ok) return id;
  const transition = planTransition(await workspace.head(id.value), {
    kind: "create",
  });
  if (!transition.ok) return transition;
  return planCreation(workspace, {
    id: id.value,
    args,
    body: parsed.value.body,
    definition: definition.value,
    retired: undefined,
  });
}

// A creation as its caller wrote it, for an identity nothing holds or one that
// an upsert brings back.
function planCreation(
  workspace: Workspace,
  input: Readonly<{
    id: string;
    args: Metadata;
    body: JsonValue | undefined;
    definition: ResolvedDefinition;
    retired: Resource | undefined;
  }>,
): Result<PlannedWrite, Fault> {
  const { id, args, body, definition, retired } = input;
  const assigned =
    body === undefined ? undefined : (
      assignedMember({
        schema: schemaOf(definition),
        schemas: workspace.catalog.schemas,
        value: body,
      })
    );
  if (assigned !== undefined)
    return refuse(
      "validation-failed",
      `body${assigned} is written only by the service`,
    );
  const starting = startingBody(workspace, definition, body);
  if (!starting.ok) return starting;
  return ok({
    action: "create",
    definition,
    arguments: args,
    body: starting.value,
    proceed: (final) => createResource(workspace, { id, args: final, retired }),
  });
}

// The exact requested identity, or a fresh one beneath the requested prefix or
// the one its type is kept under.
function allocateId(
  { facts }: Workspace,
  input: Readonly<{
    requested: CreateArguments["requestedId"];
    prefix: string | undefined;
  }>,
): Result<string, Fault> {
  const { requested } = input;
  if (requested?.kind === "exact") return checkWritable(requested.value);
  const prefix = requested?.value ?? input.prefix;
  const id = resourceIdSchema.safeParse(
    prefix === undefined ? facts.mint() : `${prefix}/${facts.mint()}`,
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
  const definition = newDefinition(workspace, parsed.value);
  if (!definition.ok) return definition;
  const starting = startingBody(workspace, definition.value, body);
  if (!starting.ok) return starting;
  const state = completeState(workspace, {
    definition: definition.value,
    body: starting.value,
    metadata,
  });
  if (!state.ok) return state;
  return stageAndPresent(
    workspace,
    nextState(workspace, { id, prior: retired, state: state.value }),
  );
}

// Declared creation defaults fill only the members the caller left out. An
// installed type's body is a record, so an omitted one starts empty.
function startingBody(
  { catalog }: Workspace,
  definition: ResolvedDefinition,
  body: JsonValue | undefined,
): Result<JsonValue | undefined, Fault> {
  if (definition.kind !== "installed") return ok(body);
  const { schema } = definition.type;
  const filled = withDefaults(
    catalog.schemas,
    schema,
    localized(catalog, schema, body ?? {}),
  );
  return filled.ok ? filled : refuse("validation-failed", filled.error);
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
        schemas: workspace.catalog.schemas,
        at: "body",
      })
    : adHocProblem(body.data);
  if (problem !== undefined) return refuse("validation-failed", problem);
  // A patch can nest a value deeper than any request could, and what is
  // stored must stay parseable.
  if (nestsTooDeep(JSON.stringify({ stored: { body: body.data, metadata } })))
    return refuse("validation-failed", NESTING_DEPTH_ERROR);
  return ok({
    ...typeOf(definition),
    body: body.data,
    ...(metadata === undefined ? {} : { metadata }),
  });
}

// A body nobody declared is still a record whose keys can be addressed.
function adHocProblem(body: JsonValue): string | undefined {
  if (!isJsonObject(body)) return "body must be an object";
  const invalidName = Object.keys(body).find((name) => !isNameSegment(name));
  return invalidName === undefined ? undefined : (
      `body holds ${JSON.stringify(invalidName)}, which no property can be named`
    );
}

export async function planUpdate(
  workspace: Workspace,
  args: Metadata,
  author: Author = "caller",
): Promise<Result<PlannedWrite, Fault>> {
  const parsed = parseWith(updateArgumentsSchema, args);
  if (!parsed.ok) return invalid(parsed.error);
  const update = parsed.value;
  const id = checkWritable(update.target.id);
  if (!id.ok) return id;
  const head = await workspace.head(id.value);
  const guards = await compileGuards(workspace, {
    args: update,
    current: head,
  });
  if (!guards.ok) return guards;
  const transition = planTransition(head, {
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
  // Edits are checked as they were written, before an implementation can
  // complete them with members only the service writes.
  const checked = editedState(workspace, {
    update,
    current,
    definition: definition.value,
    author,
  });
  if (!checked.ok) return checked;
  return ok({
    action: "update",
    definition: definition.value,
    arguments: args,
    current,
    body: checked.value.body,
    proceed: async (final, writing = { author: "implementation" }) => {
      const supplied = parseWith(updateArgumentsSchema, final);
      if (!supplied.ok) return invalid(supplied.error);
      return updateResource(workspace, {
        update: supplied.value,
        id: id.value,
        writing,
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
  const { type, authority } = update;
  const definition = newDefinition(workspace, { type, authority });
  if (!definition.ok) return definition;
  return planCreation(workspace, {
    id,
    retired,
    definition: definition.value,
    body: body.value,
    args: toJsonObject({
      type,
      authority,
      body: body.value,
      metadata: metadata.value,
      requestedId: { kind: "exact", value: id },
    }),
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
  const stored = definitionOf(workspace.catalog, current);
  if (stored.kind === "missing")
    return refuse(
      "validation-failed",
      `${current.type} is no longer installed, so the resource can only be deleted`,
    );
  if (type === null)
    return refuse("validation-failed", "A live resource needs a type");
  if (type === current.type && authority === undefined) return ok(stored);
  return newDefinition(workspace, { type, authority });
}

// A value compared with a stored one is spelled as that one is. What a patch
// writes has no declared type until it is in place.
function localEdit(catalog: Catalog, schema: BeadSchema, edit: Edit): Edit {
  if (edit.kind === "jsonpatch") return edit;
  const value = localized(catalog, schema, edit.value);
  if (edit.kind === "replace") return { ...edit, value };
  return isJsonObject(value) ? { ...edit, value } : edit;
}

function editedState(
  workspace: Workspace,
  input: Readonly<{
    update: UpdateArguments;
    current: LiveResource;
    definition: ResolvedDefinition;
    author: Author;
  }>,
): Result<
  Readonly<{ body: JsonValue; metadata: Metadata | undefined }>,
  Fault
> {
  const { update, current, definition, author } = input;
  const { catalog } = workspace;
  const { schemas } = catalog;
  const schema = schemaOf(definition);
  const retyped =
    author === "owner" ? undefined : (
      transitionProblem({
        from: schemaOf(definitionOf(catalog, current)),
        to: schema,
        schemas,
        stored: current.body,
      })
    );
  if (retyped !== undefined)
    return refuse("validation-failed", `body${retyped}`);
  const body =
    update.body === undefined ?
      ok(current.body)
    : applyEdit({
        edit: localEdit(catalog, schema, update.body),
        current: current.body,
        absentMerges: false,
        schema,
        schemas,
        author,
      });
  if (!body.ok) return body;
  const edited = localized(catalog, schema, body.value);
  if (update.metadata === undefined)
    return ok({ body: edited, metadata: current.metadata });
  const metadata = applyEdit({
    edit: update.metadata,
    current: current.metadata,
    absentMerges: true,
    schema: METADATA,
    schemas,
    author,
  });
  if (!metadata.ok) return metadata;
  const record = metadataSchema.safeParse(metadata.value);
  return record.success ?
      ok({ body: edited, metadata: record.data })
    : refuse("validation-failed", "Metadata must be an object");
}

// Applies Core's update to the live resource. A state equal to the current one
// mints no revision.
async function updateResource(
  workspace: Workspace,
  input: Readonly<{
    update: UpdateArguments;
    id: string;
    writing: Writing;
  }>,
): Promise<Result<JsonValue, Fault>> {
  const { update, id, writing } = input;
  const { author, recorded } = writing;
  const current = await workspace.head(id);
  if (current === undefined || !isLive(current))
    return err({ code: "resource-not-found" });
  const definition = writtenDefinition(workspace, { current, update });
  if (!definition.ok) return definition;
  const edited = editedState(workspace, {
    update,
    current,
    definition: definition.value,
    author,
  });
  if (!edited.ok) return edited;
  const state = completeState(workspace, {
    definition: definition.value,
    ...edited.value,
  });
  if (!state.ok) return state;
  const { catalog } = workspace;
  if (stateKey(catalog, state.value) === stateKey(catalog, current))
    return present(workspace, current);
  return stageAndPresent(
    workspace,
    nextState(workspace, {
      id,
      prior: current,
      state: state.value,
      ...(recorded === undefined ? {} : { metadata: recorded }),
    }),
  );
}
