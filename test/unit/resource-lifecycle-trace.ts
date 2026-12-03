import type { Observation } from "everystate";
import { expect } from "vitest";

import {
  type Fault,
  type Resource,
  resourceIdSchema,
  type ResourceRef,
} from "../../src/contracts.ts";
import { AppError } from "../../src/errors.ts";
import { requireDefined, type Result } from "../../src/result.ts";
import type { BdpStore, Mutation, WriteGuards } from "../../src/store.ts";
import type { StorageEngine } from "./storage-engines.ts";

const ids = ["a", "b"] as const;
const traceCause = "trace-cause";
type TraceId = (typeof ids)[number];
type Body = 1 | 2;

export type TraceCommand =
  | Readonly<{
      kind: "create";
      id: TraceId;
      value: Body;
      keyed?: boolean;
      fail?: boolean;
    }>
  | Readonly<{ kind: "claim"; id: TraceId; value: Body; fail?: boolean }>
  | Readonly<{
      kind: "put" | "patch";
      id: TraceId;
      value: Body;
      expected?: number;
      condition?: Body;
      fail?: boolean;
    }>
  | Readonly<{
      kind: "delete";
      id: TraceId;
      expected?: number;
      preview?: boolean;
      condition?: Body;
      fail?: boolean;
    }>
  | Readonly<{
      kind: "get";
      id: TraceId;
      expected?: number;
      revisionOwner?: TraceId;
    }>
  | Readonly<{ kind: "restart" }>;

type ObservedReply = Readonly<{
  code: string;
  id: string;
  rev: number;
  tx: number;
  body: number;
}>;

const initialRequest = {
  verb: "init",
  id: "",
  value: 0,
  expected: 0,
  claim: false,
  keyed: false,
  preview: false,
  fail: false,
  condition: 0,
  revisionOwner: "",
};

const initialReply: ObservedReply = {
  code: "init",
  id: "",
  rev: 0,
  tx: 0,
  body: 0,
};

function refusal(code: string): ObservedReply {
  return { ...initialReply, code };
}

function getValue<T>(result: Result<T, Fault>): T {
  if (!result.ok)
    throw new AppError(
      "internal",
      `Could not observe SQLite state: ${result.error.code}`,
    );
  return result.value;
}

function knownId(raw: string): TraceId {
  if (raw === "a" || raw === "b") return raw;
  throw new AppError("internal", `Unexpected resource id in trace: ${raw}`);
}

function observedBody(resource: Resource): number {
  if (resource.retired === true) {
    expect(resource.body).toBeNull();
    return 0;
  }
  if (resource.body === 1 || resource.body === 2) return resource.body;
  throw new AppError("internal", "Unexpected live resource body in trace");
}

async function observeStore(store: BdpStore) {
  async function allRevisions(id: TraceId): Promise<ReadonlyArray<Resource>> {
    const found = await store.revisions({ id: resourceIdSchema.parse(id) });
    if (!found.ok && found.error.code === "resource-not-found") return [];
    return getValue(found).items;
  }
  const rows = { a: await allRevisions("a"), b: await allRevisions("b") };

  function revision(id: TraceId, token: string | undefined): number {
    if (token === undefined) return 0;
    const position = rows[id].findIndex(
      (resource) => resource.id.rev === token,
    );
    expect(position, `Unknown minted revision ${token}`).toBeGreaterThanOrEqual(
      0,
    );
    return position + 1;
  }

  for (const id of ids) {
    for (const [index, resource] of rows[id].entries()) {
      expect(resource.id.id).toBe(id);
      expect(resource.id.rev).toBeDefined();
      expect(resource.provenance?.previousRevision).toBe(
        rows[id][index - 1]?.id.rev,
      );
    }
  }

  const liveRows = getValue(await store.list({})).items;
  const liveHeads = ids.flatMap((id) => {
    const head = rows[id].at(-1);
    return head === undefined || head.retired === true ? [] : [head];
  });
  expect(liveRows).toEqual(liveHeads);

  const changes = getValue(await store.pull({})).items;
  const events = changes.map((change, index) => {
    const id = knownId(change.subject.id);
    const rev = revision(id, change.subject.rev);
    const row = requireDefined(
      rows[id][rev - 1],
      "Change has no persisted revision",
    );
    expect(change.ordinal).toBe(index + 1);
    expect(change.cause).toBe(traceCause);
    expect(change.at).toBe(row.provenance?.committedAt);
    expect(change.subjectType).toBe(row.type);
    if (change.kind === "created") expect(change.representation).toEqual(row);
    if (change.kind === "updated")
      expect(change.content.representation).toEqual(row);
    if (change.kind === "deleted")
      expect(change.provenance).toEqual(row.provenance);
    return { id, rev, kind: change.kind };
  });
  return {
    raw: { rows, changes },
    state: {
      history: { a: rows.a.map(observedBody), b: rows.b.map(observedBody) },
      events,
    },
    tokenFor(id: TraceId, at: number): string | undefined {
      return at === 0 ? undefined : (
          (rows[id][at - 1]?.id.rev ?? `unminted-${at}`)
        );
    },
    revision,
    transaction(token: string | undefined): number {
      if (token === undefined) return 0;
      const matching = changes.filter((change) => change.transaction === token);
      expect(matching).toHaveLength(1);
      return requireDefined(matching[0], "Commit absent from changefeed")
        .ordinal;
    },
  };
}

type StoreObservation = Awaited<ReturnType<typeof observeStore>>;

function assertPreserved(
  previous: StoreObservation,
  current: StoreObservation,
): void {
  for (const id of ids) {
    const prior = previous.raw.rows[id];
    expect(current.raw.rows[id].slice(0, prior.length)).toEqual(prior);
  }
  expect(current.raw.changes.slice(0, previous.raw.changes.length)).toEqual(
    previous.raw.changes,
  );
}

function resourceReply(
  result: Result<Mutation<ResourceRef>, Fault>,
  snapshot: StoreObservation,
): ObservedReply {
  if (!result.ok) return refusal(result.error.code);
  const { value, transaction } = result.value;
  const id = knownId(value.id);
  return {
    code: "ok",
    id,
    rev: snapshot.revision(id, value.rev),
    tx: snapshot.transaction(transaction),
    body: 0,
  };
}

async function perform(
  store: BdpStore,
  command: Exclude<TraceCommand, { kind: "restart" }>,
  before: StoreObservation,
): Promise<(after: StoreObservation) => ObservedReply> {
  const id = resourceIdSchema.parse(command.id);
  const expected = "expected" in command ? (command.expected ?? 0) : 0;
  const owner =
    command.kind === "get" ? (command.revisionOwner ?? command.id) : command.id;
  const token = before.tokenFor(owner, expected);
  const condition = "condition" in command ? command.condition : undefined;
  const guards: WriteGuards = {
    ...(token === undefined ?
      {}
    : { expect: { kind: "revision", revision: token } }),
    ...(condition === undefined ?
      {}
    : {
        precondition: [
          { kind: "compare", field: ["body"], op: "eq", value: condition },
        ],
      }),
  };
  const resource = {
    type: "trace",
    body: "value" in command ? command.value : 1,
  };
  const context = { cause: traceCause };
  switch (command.kind) {
    case "create": {
      const result = await store.create({
        resource,
        requestedId: { kind: "exact", value: id },
        context: {
          ...context,
          ...(command.keyed === true ? { idempotencyKey: "trace-key" } : {}),
        },
      });
      return (after) => resourceReply(result, after);
    }
    case "claim":
    case "put": {
      const result = await store.put({
        id,
        resource,
        context,
        guards:
          command.kind === "claim" ? { expect: { kind: "absent" } } : guards,
      });
      return (after) => resourceReply(result, after);
    }
    case "patch": {
      const result = await store.patch({
        id,
        patch: [{ op: "replace", path: "/body", value: command.value }],
        context,
        guards,
      });
      return (after) => resourceReply(result, after);
    }
    case "delete": {
      const result = await store.delete({
        id,
        context,
        guards,
        mode: command.preview === true ? "dry-run" : "commit",
      });
      return (after) => {
        if (!result.ok) return refusal(result.error.code);
        expect(result.value.value.cascaded).toEqual([]);
        expect(result.value.value.dryRun).toBe(command.preview ?? false);
        return {
          code: "ok",
          id,
          rev: after.revision(command.id, result.value.value.rev),
          tx: after.transaction(result.value.transaction),
          body: 0,
        };
      };
    }
    case "get": {
      const result = await store.get({
        id,
        ...(token === undefined ? {} : { revision: token }),
      });
      return (after) => {
        if (!result.ok) return refusal(result.error.code);
        const revision = after.revision(command.id, result.value.id.rev);
        return {
          code: "ok",
          id: result.value.id.id,
          rev: revision,
          tx: 0,
          body: observedBody(result.value),
        };
      };
    }
  }
}

function describeCommand(command: Exclude<TraceCommand, { kind: "restart" }>) {
  const request = {
    verb: command.kind === "claim" ? "put" : command.kind,
    id: command.id,
    value: "value" in command ? command.value : 0,
    expected: "expected" in command ? (command.expected ?? 0) : 0,
    claim: command.kind === "claim",
    keyed: command.kind === "create" && command.keyed === true,
    preview: command.kind === "delete" && command.preview === true,
    fail: "fail" in command && command.fail,
    condition: "condition" in command ? (command.condition ?? 0) : 0,
    revisionOwner:
      command.kind === "get" && (command.expected ?? 0) > 0 ?
        (command.revisionOwner ?? command.id)
      : "",
  };
  switch (command.kind) {
    case "create":
      return {
        action: "Create",
        request,
        params: [request.id, request.value, request.keyed, request.fail],
      };
    case "claim":
      return {
        action: "Claim",
        request,
        params: [request.id, request.value, request.fail],
      };
    case "put":
    case "patch":
      return {
        action: command.kind === "put" ? "Put" : "Patch",
        request,
        params: [
          request.id,
          request.value,
          request.expected,
          request.fail,
          request.condition,
        ],
      };
    case "delete":
      return {
        action: "Delete",
        request,
        params: [
          request.id,
          request.expected,
          request.preview,
          request.fail,
          request.condition,
        ],
      };
    case "get":
      return {
        action: "Get",
        request,
        params: [request.id, request.expected, request.revisionOwner],
      };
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
    let request = initialRequest;
    let reply = initialReply;
    const trace: Observation[] = [
      { state: { ...snapshot.state, replay: "", request, reply } },
    ];
    for (const command of options.commands) {
      if (command.kind === "restart") {
        await store.close();
        store = await open();
        const reopened = await observeStore(store);
        assertPreserved(snapshot, reopened);
        snapshot = reopened;
        trace.push({
          action: "Restart",
          state: { ...snapshot.state, request, reply },
        });
        continue;
      }
      const description = describeCommand(command);
      request = description.request;
      attempt = { fail: request.fail, commits: 0 };
      let convert;
      try {
        convert = await perform(store, command, snapshot);
      } catch (error: unknown) {
        if (
          attempt.commits !== 1 ||
          !attempt.fail ||
          !(error instanceof AppError)
        ) {
          throw error;
        }
        if (error !== injected && error.cause !== injected) throw error;
        convert = () => refusal("rollback");
      }
      const after = await observeStore(store);
      assertPreserved(snapshot, after);
      snapshot = after;
      reply = convert(snapshot);
      expect(attempt.commits).toBe(
        reply.tx !== 0 || reply.code === "rollback" ? 1 : 0,
      );
      trace.push({
        action: description.action,
        params: description.params,
        state: { ...snapshot.state, request, reply },
      });
    }
    return trace;
  } finally {
    await store.close();
  }
}
