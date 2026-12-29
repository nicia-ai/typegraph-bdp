import type { Observation } from "everystate";
import { expect } from "vitest";
import { z } from "zod";

import type { TypeGraphStore } from "../../src/adapters/typegraph.ts";
import {
  type Fault,
  isLive,
  type Resource,
  resourceSchema,
  type Revision,
  revisionSchema,
} from "../../src/contracts.ts";
import type { Reply } from "../../src/contracts/calls.ts";
import type { ChangeEvent } from "../../src/contracts/transfer.ts";
import { AppError } from "../../src/errors.ts";
import { assertNever, requireDefined, type Result } from "../../src/result.ts";
import {
  coreOperation,
  exported,
  idOf,
  send,
  valueOf,
  wholeLog,
} from "./core-calls.ts";
import {
  everyResource,
  fullPage,
  type StorageEngine,
  success,
} from "./storage-engines.ts";
import { expectExtends } from "./tla-model.ts";

const ids = ["a", "b"] as const;
type TraceId = (typeof ids)[number];
type Body = 1 | 2;
export const absences = ["refuse", "upsert", "require"] as const;
type Absence = (typeof absences)[number];

type Guards = Readonly<{ expected?: number; condition?: Body }>;
type Failing = Readonly<{ fail?: boolean }>;
export type TraceCommand =
  | (Readonly<{ kind: "create"; id: TraceId; value: Body; keyed?: boolean }> &
      Failing)
  | (Readonly<{ kind: "update"; id: TraceId; value: Body; absent?: Absence }> &
      Guards &
      Failing)
  | (Readonly<{ kind: "delete"; id: TraceId; dryRun?: boolean }> &
      Guards &
      Failing)
  | (Readonly<{ kind: "import"; id: TraceId; value: Body; replace?: boolean }> &
      Failing)
  | Readonly<{ kind: "get"; id: TraceId; expected?: number; owner?: TraceId }>
  | Readonly<{ kind: "restart" }>;
type Step = Exclude<TraceCommand, { kind: "restart" }>;

const traceType = "trace";
const traceKey = "trace-key";

const stateSchema = z.strictObject({
  state: z.union([z.literal(1), z.literal(2)]),
});
const holding = (state: number) => ({ state });

const blankRequest = {
  verb: "init",
  id: "",
  value: 0,
  expected: 0,
  condition: 0,
  absent: "refuse",
  keyed: false,
  dryRun: false,
  replace: false,
  owner: "",
  fail: false,
};
type ObservedReply = Readonly<{
  code: string;
  id: string;
  rev: number;
  tx: number;
  body: number;
}>;
const refusal = (code: string): ObservedReply => ({
  code,
  id: "",
  rev: 0,
  tx: 0,
  body: 0,
});

function bodyIn(resource: Resource): number {
  if (!isLive(resource)) {
    expect(resource.body).toBeNull();
    return 0;
  }
  return stateSchema.parse(resource.body).state;
}

// Reads the whole scope through every read it offers and checks that they
// agree, so one observation stands for all of them.
async function observeStore(store: TypeGraphStore) {
  const history = async (id: TraceId): Promise<ReadonlyArray<Resource>> => {
    const found = await store.revisions({ ...fullPage, id: idOf(id) });
    if (!found.ok && found.error.code === "resource-not-found") return [];
    return success(found).items;
  };
  const rows = { a: await history("a"), b: await history("b") };
  const revisionOf = (id: TraceId, token: string | undefined): number => {
    if (token === undefined) return 0;
    const at = rows[id].findIndex((resource) => resource.id.rev === token);
    expect(at, `Unknown revision ${token}`).toBeGreaterThanOrEqual(0);
    return at + 1;
  };
  for (const id of ids)
    for (const [index, resource] of rows[id].entries()) {
      const prior = rows[id][index - 1];
      expect(resource.id.id).toBe(id);
      expect(resource.provenance?.previousRevision).toBe(prior?.id.rev);
      if (prior !== undefined) expect(resource.createdAt).toBe(prior.createdAt);
    }

  const heads = ids.flatMap((id) => rows[id].at(-1) ?? []).filter(isLive);
  const listed = await everyResource(store);
  expect(listed.filter(({ type }) => type === traceType)).toEqual(heads);

  const events = await wholeLog(store);
  const log = events.map((event, index) => {
    expect(event.ordinal).toBe(index + 1);
    return rowOf(event, rows, revisionOf);
  });
  const committed = events.flatMap((event) =>
    "subject" in event ? [event.subject] : [],
  );
  const backup = await exported(store, true);
  expect(backup.map((resource) => resource.id)).toEqual(committed);
  expect(backup.filter(({ current }) => current === true)).toHaveLength(
    ids.filter((id) => rows[id].length > 0).length,
  );
  const current = await exported(store, false);
  expect(new Set(current)).toEqual(new Set(heads));

  return {
    raw: { rows, events },
    state: {
      history: { a: rows.a.map(bodyIn), b: rows.b.map(bodyIn) },
      log,
    },
    revisionOf,
    tokenAt: (id: TraceId, at: number): Revision | undefined =>
      at === 0 ? undefined : (
        revisionSchema.parse(rows[id][at - 1]?.id.rev ?? `unminted-${at}`)
      ),
    ordinalOf(transaction: string | undefined): number {
      if (transaction === undefined) return 0;
      const matching = events.filter(
        (event) => "transaction" in event && event.transaction === transaction,
      );
      expect(matching).toHaveLength(1);
      return requireDefined(matching[0], "The log lacks a commit").ordinal;
    },
  };
}
type StoreObservation = Awaited<ReturnType<typeof observeStore>>;

function rowOf(
  event: ChangeEvent,
  rows: Readonly<Record<TraceId, ReadonlyArray<Resource>>>,
  revisionOf: (id: TraceId, token: string | undefined) => number,
) {
  const frame = { kind: event.kind, id: "", rev: 0, code: "" };
  switch (event.kind) {
    case "call-enter":
      return frame;
    case "call-leave":
      return {
        ...frame,
        code:
          event.outcome.kind === "fault" ? event.outcome.problem.code : "ok",
      };
    case "created":
    case "updated":
    case "deleted": {
      const id = z.enum(ids).parse(event.subject.id);
      const rev = revisionOf(id, event.subject.rev);
      const stored = requireDefined(
        rows[id][rev - 1],
        "The log names a revision the history lacks",
      );
      expect(event.lastInTransaction).toBe(true);
      expect(event.at).toBe(stored.provenance?.committedAt);
      expect(event.subjectType).toBe(stored.type);
      if (event.kind === "created")
        expect(event.representation).toEqual(stored);
      if (event.kind === "updated")
        expect(event.content.representation).toEqual(stored);
      if (event.kind === "deleted")
        expect(event.provenance).toEqual(stored.provenance);
      return { ...frame, id, rev };
    }
    default:
      return assertNever(event);
  }
}

function expectPreserved(
  previous: StoreObservation,
  current: StoreObservation,
): void {
  for (const id of ids)
    expectExtends(
      previous.raw.rows[id],
      current.raw.rows[id],
      `History of ${id}`,
    );
  expectExtends(previous.raw.events, current.raw.events, "Change log");
}

const deletionSchema = z.strictObject({
  affected: z
    .tuple([z.strictObject({ id: z.enum(ids), rev: z.string().optional() })])
    .readonly(),
  affectedToken: z.string().optional(),
  cascadeRequired: z.literal(false),
  dryRun: z.boolean(),
});

// What a Call answered, in the terms of the log and history after it.
function callReply(
  result: Result<Reply, Fault>,
  after: StoreObservation,
  command: Step,
): ObservedReply {
  if (!result.ok) return refusal(result.error.code);
  const { outcome, transaction } = result.value;
  if (outcome.kind === "fault") {
    expect(transaction).toBeUndefined();
    return refusal(outcome.problem.code);
  }
  const value = valueOf(result);
  const tx = after.ordinalOf(transaction);
  if (command.kind === "delete") {
    const { affected, dryRun } = deletionSchema.parse(value);
    expect(dryRun).toBe(command.dryRun ?? false);
    const [{ id, rev }] = affected;
    return { code: "ok", id, rev: after.revisionOf(id, rev), tx, body: 0 };
  }
  const resource = resourceSchema.parse(value);
  const id = z.enum(ids).parse(resource.id.id);
  return {
    code: "ok",
    id,
    rev: after.revisionOf(id, resource.id.rev),
    tx,
    body: bodyIn(resource),
  };
}

function guardsOf(
  { expected = 0, condition }: Guards,
  token: Revision | undefined,
) {
  return {
    ...(expected === 0 ? {} : { ifRevision: token }),
    ...(condition === undefined ?
      {}
    : {
        precondition: [
          {
            kind: "compare",
            field: ["body", "state"],
            op: "eq",
            value: condition,
          },
        ],
      }),
  };
}

// Runs one command and answers with how to read its reply once the scope it
// left has been observed.
async function perform(
  store: TypeGraphStore,
  command: Step,
  before: StoreObservation,
): Promise<(after: StoreObservation) => ObservedReply> {
  const { id } = command;
  const called = (result: Result<Reply, Fault>) => (after: StoreObservation) =>
    callReply(result, after, command);
  switch (command.kind) {
    case "create":
      return called(
        await send(store, coreOperation("create"), {
          arguments: {
            type: traceType,
            body: holding(command.value),
            requestedId: { kind: "exact", value: id },
          },
          ...(command.keyed === true ? { idempotencyKey: traceKey } : {}),
        }),
      );
    case "update": {
      const { absent = "refuse", expected = 0 } = command;
      return called(
        await send(store, coreOperation("update"), {
          arguments: {
            target: { id },
            type: traceType,
            body: { kind: "replace", value: holding(command.value) },
            ...guardsOf(command, before.tokenAt(id, expected)),
            ...(absent === "refuse" ? {} : { upsert: true }),
            ...(absent === "require" ? { ifAbsent: true } : {}),
          },
        }),
      );
    }
    case "delete":
      return called(
        await send(store, coreOperation("delete"), {
          arguments: {
            target: { id },
            ...guardsOf(command, before.tokenAt(id, command.expected ?? 0)),
            ...(command.dryRun === undefined ? {} : { dryRun: command.dryRun }),
          },
        }),
      );
    case "import": {
      const report = success(
        await store.import({
          mode: "current",
          dryRun: false,
          conflict: command.replace === true ? "replace" : "fail",
          records: [
            { id: { id }, type: traceType, body: holding(command.value) },
          ],
        }),
      );
      const code =
        report.imported === 0 ? "conflict"
        : report.unchanged === 1 ? "unchanged"
        : "imported";
      return () => refusal(code);
    }
    case "get": {
      const { expected = 0, owner = id } = command;
      const revision = before.tokenAt(owner, expected);
      const result = await store.get({
        id: idOf(id),
        ...(revision === undefined ? {} : { revision }),
      });
      return (after) =>
        result.ok ?
          {
            code: "ok",
            id: result.value.id.id,
            rev: after.revisionOf(id, result.value.id.rev),
            tx: 0,
            body: bodyIn(result.value),
          }
        : refusal(result.error.code);
    }
    default:
      return assertNever(command);
  }
}

function describeStep(command: Step) {
  const { id } = command;
  switch (command.kind) {
    case "create": {
      const { value, keyed = false, fail = false } = command;
      return {
        action: "Create",
        params: [id, value, keyed, fail],
        request: { ...blankRequest, verb: "create", id, value, keyed, fail },
      };
    }
    case "update": {
      const { value, expected = 0, condition = 0, fail = false } = command;
      const { absent = "refuse" } = command;
      return {
        action: "Update",
        params: [id, value, expected, condition, absent, fail],
        request: {
          ...blankRequest,
          verb: "update",
          id,
          value,
          expected,
          condition,
          absent,
          fail,
        },
      };
    }
    case "delete": {
      const { expected = 0, condition = 0, dryRun = false } = command;
      const { fail = false } = command;
      return {
        action: "Delete",
        params: [id, expected, condition, dryRun, fail],
        request: {
          ...blankRequest,
          verb: "delete",
          id,
          expected,
          condition,
          dryRun,
          fail,
        },
      };
    }
    case "import": {
      const { value, replace = false, fail = false } = command;
      return {
        action: "Import",
        params: [id, value, replace, fail],
        request: { ...blankRequest, verb: "import", id, value, replace, fail },
      };
    }
    case "get": {
      const { expected = 0 } = command;
      const owner = expected === 0 ? "" : (command.owner ?? id);
      return {
        action: "Get",
        params: [id, expected, owner],
        request: { ...blankRequest, verb: "get", id, expected, owner },
      };
    }
    default:
      return assertNever(command);
  }
}

export async function traceStore(options: {
  engine: StorageEngine;
  commands: ReadonlyArray<TraceCommand>;
  location?: string;
}): Promise<Observation[]> {
  const injected = new AppError("internal", "Injected pre-commit fault");
  let attempt = { fail: false, commits: 0 };
  let time = Date.UTC(2026, 0, 1);
  const open = () =>
    options.engine.open({
      ...(options.location === undefined ? {} : { location: options.location }),
      clock: () => new Date(time++),
      beforeCommit() {
        attempt.commits += 1;
        if (attempt.fail) throw injected;
      },
    });
  let store = await open();
  try {
    let snapshot = await observeStore(store);
    let request = blankRequest;
    let reply = refusal("init");
    const trace: Observation[] = [
      { state: { ...snapshot.state, request, reply } },
    ];
    for (const command of options.commands) {
      if (command.kind === "restart") {
        await store.close();
        store = await open();
        const reopened = await observeStore(store);
        expectPreserved(snapshot, reopened);
        snapshot = reopened;
        trace.push({
          action: "Restart",
          state: { ...snapshot.state, request, reply },
        });
        continue;
      }
      const { action, params, ...step } = describeStep(command);
      request = step.request;
      attempt = { fail: request.fail, commits: 0 };
      let readReply;
      try {
        readReply = await perform(store, command, snapshot);
      } catch (error: unknown) {
        const staged = attempt.fail && attempt.commits === 1;
        if (!staged || !(error instanceof AppError)) throw error;
        if (error !== injected && error.cause !== injected) throw error;
        readReply = () => refusal("rollback");
      }
      const after = await observeStore(store);
      expectPreserved(snapshot, after);
      reply = readReply(after);
      const logged = after.state.log.length > snapshot.state.log.length;
      expect(attempt.commits).toBe(logged || reply.code === "rollback" ? 1 : 0);
      snapshot = after;
      trace.push({
        action,
        params,
        state: { ...snapshot.state, request, reply },
      });
    }
    return trace;
  } finally {
    await store.close();
  }
}
