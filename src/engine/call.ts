import { createHash } from "node:crypto";

import { z } from "zod";

import type {
  Fault,
  JsonValue,
  LiveResource,
  Metadata,
  ResourceRef,
} from "../contracts.ts";
import type { CallRequest } from "../contracts/calls.ts";
import {
  type BeadSchema,
  beadSchemaSchema,
  TRANSFER_FORMATS,
} from "../contracts/model.ts";
import { invalid } from "../domain/fault.ts";
import { canonicalJson, toJson } from "../domain/json.ts";
import { CORE, MODEL, STDLIB } from "../domain/packages/authorities.ts";
import { type Catalog } from "../domain/packages/catalog.ts";
import {
  WRITE_ACTIONS,
  type WriteAction,
} from "../domain/packages/descriptors.ts";
import type { InstalledOperation } from "../domain/packages/operations.ts";
import { typeKey } from "../domain/packages/schemas.ts";
import { valueProblem } from "../domain/packages/value.ts";
import { localized } from "../domain/references.ts";
import { AppError } from "../errors.ts";
import { err, ok, requireDefined, type Result } from "../result.ts";
import { planDelete } from "./core-delete.ts";
import { planCreate, type PlannedWrite, planUpdate } from "./core-writes.ts";
import { graphProblem } from "./graph-policy.ts";
import { refusedGuard } from "./guards.ts";
import {
  faulted,
  type Implementation,
  type OperationContext,
  type Run,
  settle,
  type Settlement,
} from "./implementation.ts";
import type { Installation } from "./installation.ts";
import { presentCurrent } from "./presenting.ts";
import type { Workspace } from "./workspace.ts";

// One Call, from its named arguments to its settlement.

// What delivering a reply needs of the operation's signature. A replay record
// keeps it, so a retry is encoded under the contract it was accepted under.
export const callContractSchema = z
  .strictObject({
    requestFormats: z.array(z.enum(TRANSFER_FORMATS)).readonly(),
    responseFormats: z.array(z.enum(TRANSFER_FORMATS)).readonly(),
    // The parameter whose items a JSON Lines request carries.
    upload: z.string().optional(),
    success: beadSchemaSchema.optional(),
  })
  .readonly();
export type CallContract = z.infer<typeof callContractSchema>;

export function contractOf(operation: InstalledOperation): CallContract {
  const { requestFormats, responseFormats, request, body } = operation;
  const { success } = body.signature;
  return {
    requestFormats,
    responseFormats,
    ...(request?.name === undefined ? {} : { upload: request.name }),
    ...(success === undefined ? {} : { success }),
  };
}

// Matches arguments with parameters by name, fills declared defaults, checks
// every value against its declared type and spells references to this scope one
// way.
export function bindArguments(
  input: Readonly<{
    catalog: Catalog;
    operation: InstalledOperation;
    arguments: Metadata;
  }>,
): Result<Metadata, Fault> {
  const { catalog, operation, arguments: supplied } = input;
  const { parameters = [] } = operation.body.signature;
  const names = new Set(parameters.map(({ name }) => name));
  const unknown = Object.keys(supplied).find((name) => !names.has(name));
  if (unknown !== undefined) return invalid(`Unknown argument: ${unknown}`);
  const bound = Object.fromEntries([
    ...parameters.flatMap(({ name, default: fallback }) =>
      fallback === undefined ? [] : [[name, fallback] as const],
    ),
    ...Object.entries(supplied),
  ]);
  for (const { name, type, required } of parameters) {
    const value = Object.hasOwn(bound, name) ? bound[name] : undefined;
    if (value === undefined) {
      if (required === true) return invalid(`Missing argument: ${name}`);
      continue;
    }
    const problem = valueProblem({
      schema: type,
      value,
      schemas: catalog.schemas,
      at: name,
    });
    if (problem !== undefined)
      return invalid(
        problem,
        operation.authority === STDLIB && name === "where" ?
          "malformed-query"
        : undefined,
      );
  }
  return ok(
    Object.fromEntries(
      parameters.flatMap(({ name, type }) => {
        const value = Object.hasOwn(bound, name) ? bound[name] : undefined;
        return value === undefined ?
            []
          : [[name, localized(catalog, type, value)] as const];
      }),
    ),
  );
}

// What two uses of one key must share: everything the caller sent but the key
// and how it wants the reply delivered, before any default is applied.
export function fingerprintOf(
  input: Readonly<{ operation: string; request: CallRequest }>,
): string {
  const {
    idempotencyKey: _key,
    outputFormat: _format,
    metadata = {},
    ...rest
  } = input.request;
  return createHash("sha256")
    .update(
      canonicalJson(
        toJson({ operation: input.operation, ...rest, metadata }) ?? null,
      ),
    )
    .digest("hex");
}

export type PreparedCall = Readonly<{
  operation: InstalledOperation;
  arguments: Metadata;
  // The resource to find before dispatch.
  target: ResourceRef | undefined;
  run: Run;
}>;

// Everything that can refuse a Call before it is dispatched.
export function prepareCall(
  input: Readonly<{
    installation: Installation;
    operation: InstalledOperation;
    arguments: Metadata;
  }>,
): Result<PreparedCall, Fault> {
  const { installation, operation } = input;
  const { catalog, implementations } = installation;
  const bound = bindArguments({ ...input, catalog });
  if (!bound.ok) return bound;
  const refused =
    writeOf(catalog, operation) === undefined ? undefined : (
      refusedGuard(installation.revisionModel, bound.value)
    );
  if (refused !== undefined) return err(refused);
  const implementation = requireDefined(
    implementations.get(operation.id),
    `${operation.id} has no implementation`,
  );
  const run = implementation.prepare({ arguments: bound.value, catalog });
  return run.ok ?
      ok({
        operation,
        arguments: bound.value,
        target: implementation.target?.(bound.value),
        run: run.value,
      })
    : run;
}

const PLANNERS: Readonly<
  Record<
    WriteAction,
    (
      workspace: Workspace,
      args: Metadata,
    ) => Promise<Result<PlannedWrite, Fault>>
  >
> = { create: planCreate, update: planUpdate, delete: planDelete };

type Session = Readonly<{ installation: Installation; workspace: Workspace }>;

// Runs a prepared Call and checks the graph it would leave. A workspace holds
// effects to commit only when the settlement is a success.
export async function executeCall(
  session: Session,
  { operation, arguments: args, run }: PreparedCall,
): Promise<Settlement> {
  const action = registeredAction(session.installation.catalog, operation.id);
  const settlement =
    action === undefined ?
      await run(contextOf(session, { authority: operation.authority }))
    : await runWrite(session, { action, args, named: operation.id });
  if (settlement.kind === "fault" || settlement.kind === "canceled")
    return settlement;
  checkSettled(session.installation.catalog, operation, settlement);
  if (settlement.kind === "failure") return settlement;
  const problem = await graphProblem(session.workspace);
  return problem === undefined ? settlement : faulted(problem.fault);
}

// A host operation that succeeds or fails outside its own signature is the
// host's defect, and nothing it staged may commit.
function checkSettled(
  catalog: Catalog,
  { authority, id, body }: InstalledOperation,
  settlement: Extract<Settlement, Readonly<{ kind: "success" | "failure" }>>,
): void {
  if (authority === MODEL || authority === CORE || authority === STDLIB) return;
  const { success, failure } = body.signature;
  const [schema, value] =
    settlement.kind === "success" ?
      [success, settlement.value]
    : [failure, settlement.error];
  if (schema === undefined && settlement.kind === "failure")
    throw new AppError("internal", `${id} declares no failure`);
  const problem =
    schema === undefined ? undefined : (
      valueProblem({
        schema,
        value,
        from: "service",
        schemas: catalog.schemas,
      })
    );
  if (problem !== undefined)
    throw new AppError("internal", `${id} broke its signature: ${problem}`);
}

// The write an operation carries out for some type, unless it is Core's own.
function registeredAction(
  catalog: Catalog,
  operation: string,
): WriteAction | undefined {
  return WRITE_ACTIONS.find((action) =>
    [...catalog.types.values()].some(
      ({ writes }) =>
        writes[action] === operation &&
        catalog.operations.get(operation)?.authority !== CORE,
    ),
  );
}

// The Core write an operation is, whether Core's own or a type's.
const writeOf = (
  catalog: Catalog,
  { authority, member, id }: InstalledOperation,
): WriteAction | undefined =>
  authority === CORE ?
    WRITE_ACTIONS.find((action) => action === member)
  : registeredAction(catalog, id);

const UNREGISTERED = faulted({
  code: "capability-not-supported",
  detail: "Only a registered write can proceed to Core's",
});

const UNREVIEWED = faulted({
  code: "capability-not-supported",
  detail: "Nobody reviews changes to this scope",
});
const UNCHANGED = faulted({
  code: "validation-failed",
  detail: "This write changes nothing, so there is nothing to propose",
});

function contextOf(
  session: Session,
  running: Readonly<{ authority: string | undefined; plan?: PlannedWrite }>,
): OperationContext {
  const { installation, workspace } = session;
  const { authority, plan } = running;
  const { catalog } = installation;
  return {
    catalog,
    at: workspace.facts.at,
    provenance: workspace.facts.provenance,
    view: () => workspace.view(),
    resources: async (types) => {
      const shown: LiveResource[] = [];
      for (const resource of await workspace.live(types))
        shown.push(await presentCurrent(workspace.present, resource));
      return shown;
    },
    read: async (id, rev) => {
      const resource =
        rev === undefined ?
          await workspace.head(id)
        : await workspace.revision(id, rev);
      return resource === undefined ? undefined : (
          presentCurrent(workspace.present, resource)
        );
    },
    referrers: workspace.referrers,
    create: (args) => runWrite(session, { action: "create", args }),
    update: (args) => runWrite(session, { action: "update", args }),
    delete: (args) => runWrite(session, { action: "delete", args }),
    propose: (action, args) => proposeWrite(session, { action, args }),
    maintain: (args, recorded) =>
      maintain(workspace, { args, authority, recorded }),
    planned:
      plan === undefined ? undefined : (
        { arguments: plan.arguments, current: plan.current, body: plan.body }
      ),
    proceed: async (args) =>
      plan === undefined ? UNREGISTERED : settle(await plan.proceed(args)),
    complete: async (body) =>
      plan === undefined ? UNREGISTERED : (
        settle(
          await plan.proceed(
            {
              ...plan.arguments,
              body:
                plan.current === undefined ?
                  body
                : { kind: "replace", value: body },
            },
            { author: "owner" },
          ),
        )
      ),
  };
}

// An update by the package that owns the type, with the service's authority over
// that type's members.
async function maintain(
  workspace: Workspace,
  input: Readonly<{
    args: Metadata;
    authority: string | undefined;
    recorded: Metadata | undefined;
  }>,
): Promise<Settlement> {
  const { args, authority, recorded } = input;
  const planned = await planUpdate(workspace, args, "owner");
  if (!planned.ok) return faulted(planned.error);
  const { action, definition, proceed } = planned.value;
  const owned =
    definition.kind === "installed" &&
    [definition.type.type, ...definition.type.supertypes].some(
      (type) => type.authority === authority,
    );
  if (!owned || action !== "update")
    throw new AppError(
      "internal",
      "An operation may maintain only live resources of its own package's types",
    );
  return settle(await proceed(args, { author: "owner", recorded }));
}

// Runs a write up to the change it would make. The refusal that stands in for
// that change ends the write, so nothing here is ever staged.
async function proposeWrite(
  { installation, workspace }: Session,
  input: Readonly<{ action: WriteAction; args: Metadata }>,
): Promise<Settlement> {
  const { propose } = workspace.model;
  if (propose === undefined) return UNREVIEWED;
  const waiting: JsonValue[] = [];
  const settlement = await runWrite(
    {
      installation,
      workspace: {
        ...workspace,
        stage: async (resource) => {
          const proposed = await propose(resource);
          if (!proposed.ok) return proposed;
          waiting.push(proposed.value);
          return err({ code: "forbidden", detail: "Proposed, not made" });
        },
      },
    },
    input,
  );
  const [proposed] = waiting;
  if (proposed !== undefined) return { kind: "success", value: proposed };
  return settlement.kind === "success" ? UNCHANGED : settlement;
}

// Plans a write and hands it to the operation its resulting type registers.
// A Call that names one such operation directly must name the right one.
async function runWrite(
  session: Session,
  input: Readonly<{ action: WriteAction; args: Metadata; named?: string }>,
): Promise<Settlement> {
  const { installation, workspace } = session;
  const { action, args, named } = input;
  const planned = await PLANNERS[action](workspace, args);
  if (!planned.ok) return faulted(planned.error);
  const plan = planned.value;
  if (named !== undefined && registeredWrite(session, plan, action) !== named)
    return faulted({
      code: "invalid-parameter",
      detail: `${named} does not carry out this type's ${action}`,
    });
  const { catalog, implementations } = installation;
  const selected = registeredWrite(session, plan, plan.action);
  const hosted =
    selected === undefined ? hostedWrite(session, plan) : undefined;
  if (selected === undefined && hosted === undefined)
    return settle(await plan.proceed(plan.arguments));
  const implementation =
    selected === undefined ?
      hosted?.implementation
    : implementations.get(selected);
  const authority =
    selected === undefined ?
      hosted?.authority
    : catalog.operations.get(selected)?.authority;
  if (implementation === undefined)
    return faulted({
      code: "temporarily-unavailable",
      detail: `${selected} is registered but unavailable`,
    });
  const run = implementation.prepare({ arguments: plan.arguments, catalog });
  return run.ok ?
      run.value(contextOf(session, { authority, plan }))
    : faulted(run.error);
}

// What the host carries out a type's write with where the type registers no
// operation for it. The nearest type that has one answers.
function hostedWrite(
  { installation }: Session,
  { definition, action }: PlannedWrite,
):
  | Readonly<{ implementation: Implementation; authority: string | undefined }>
  | undefined {
  if (definition.kind !== "installed") return undefined;
  const { type, supertypes } = definition.type;
  for (const item of [type, ...supertypes]) {
    const found = installation.writes.get(typeKey(item))?.[action];
    if (found !== undefined)
      return { implementation: found, authority: item.authority };
  }
  return undefined;
}

// The operation a type registers for an action, or nothing where Core's own
// behavior applies.
function registeredWrite(
  { installation }: Session,
  { definition }: PlannedWrite,
  action: WriteAction,
): string | undefined {
  if (definition.kind !== "installed") return undefined;
  const id = definition.type.writes[action];
  return (
      id !== undefined &&
        installation.catalog.operations.get(id)?.authority !== CORE
    ) ?
      id
    : undefined;
}

export const successSchema = (contract: CallContract): BeadSchema =>
  contract.success ?? { kind: "any" };
