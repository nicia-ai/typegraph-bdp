import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Observation } from "everystate";
import { expect } from "vitest";
import { z } from "zod";

import {
  type Fault,
  resourceIdSchema,
  type ResourceRef,
} from "../../src/contracts.ts";
import { AppError } from "../../src/errors.ts";
import { requireDefined, type Result } from "../../src/result.ts";
import type { BdpStore, Mutation } from "../../src/store.ts";
import type { StorageEngine } from "./storage-engines.ts";

export const raceCallers = ["a", "b"] as const;
export const raceScenarios = ["keyed-create", "cas-put"] as const;
export const raceDeliveries = ["reply", "lost", "rollback"] as const;
type Caller = (typeof raceCallers)[number];
type Scenario = (typeof raceScenarios)[number];
type Delivery = (typeof raceDeliveries)[number];
type Reply = Readonly<{ code: string; id: string; rev: number; tx: number }>;
type Client = Readonly<{ phase: string; response: Reply }>;
type RaceOptions = Readonly<{
  engine: StorageEngine;
  scenario: Scenario;
  first: Caller;
  delivery: Readonly<Record<Caller, Delivery>>;
}>;
type WriteResult = Result<Mutation<ResourceRef>, Fault>;

const callerSchema = z.enum(raceCallers);
const seed = resourceIdSchema.parse("target");
const traceType = "race-trace";
const injected = new AppError(
  "internal",
  "Race injected at the pre-commit boundary",
);

function noWrite(code: string): Reply {
  return { code, id: "", rev: 0, tx: 0 };
}

function client(phase: string, response: Reply): Client {
  return { phase, response };
}

function success<T>(result: Result<T, Fault>): T {
  expect(result.ok ? undefined : result.error).toBeUndefined();
  return requireDefined(
    result.ok ? result.value : undefined,
    "Unexpected store refusal",
  );
}

async function readDurable(store: BdpStore, scenario: Scenario) {
  const changes = success(await store.pull({})).items;
  const createdOrUpdated = changes.flatMap((event) => {
    if (event.kind === "created") return [event.representation];
    if (event.kind === "updated") return [event.content.representation];
    return [];
  });
  expect(createdOrUpdated).toHaveLength(changes.length);
  for (const [index, event] of changes.entries()) {
    expect(event.ordinal).toBe(index + 1);
    expect(event.subject).toEqual(createdOrUpdated[index]?.id);
  }

  const offset = scenario === "cas-put" ? 1 : 0;
  if (offset > 0) {
    expect(changes[0]?.kind).toBe("created");
    expect(createdOrUpdated[0]?.body).toBe("seed");
  }
  const commits = createdOrUpdated.slice(offset).map((resource, index) => {
    const who = callerSchema.parse(resource.body);
    const event = changes[index + offset];
    expect(event?.kind).toBe(scenario === "cas-put" ? "updated" : "created");
    expect(event?.cause).toBe(who);
    expect(resource.id.id).toBe(scenario === "cas-put" ? seed : who);
    return who;
  });
  for (const id of [
    seed,
    ...raceCallers.map((entry) => resourceIdSchema.parse(entry)),
  ]) {
    const expected = createdOrUpdated.filter((entry) => entry.id.id === id);
    const history = await store.revisions({ id });
    const current = await store.get({ id });
    if (expected.length === 0) {
      expect(history).toMatchObject({
        ok: false,
        error: { code: "resource-not-found" },
      });
      expect(current).toMatchObject({
        ok: false,
        error: { code: "resource-not-found" },
      });
    } else {
      expect(success(history).items).toEqual(expected);
      expect(success(current)).toEqual(expected.at(-1));
    }
  }
  expect(success(await store.list({})).items).toEqual([
    ...new Map(
      createdOrUpdated.map((resource) => [resource.id.id, resource]),
    ).values(),
  ]);
  return {
    changes,
    commits,
    observe(reply: WriteResult): Reply {
      if (!reply.ok) return noWrite(reply.error.code);
      const { value, transaction } = reply.value;
      const ownRevisions = createdOrUpdated.filter(
        (resource) => resource.id.id === value.id,
      );
      const local = ownRevisions.findIndex(
        (resource) => resource.id.rev === value.rev,
      );
      expect(local).toBeGreaterThanOrEqual(0);
      const committed =
        transaction === undefined ? 0 : (
          requireDefined(
            changes.find((event) => event.transaction === transaction),
            "Unknown transaction",
          ).ordinal
        );
      return { code: "ok", id: value.id, rev: local + 1, tx: committed };
    },
  };
}

export async function traceRacingCommits(options: RaceOptions): Promise<
  Readonly<{
    candidates: [Observation[], Observation[]];
    commits: ReadonlyArray<Caller>;
  }>
> {
  const { engine, scenario, first, delivery } = options;
  const other = first === "a" ? "b" : "a";
  const direction = [first, other] as const;
  const dir = await mkdtemp(join(tmpdir(), "bdp-race-trace-"));
  const location = join(dir, "scope");
  const cleanup: (() => Promise<void>)[] = [];
  try {
    const bootstrap = await engine.open({ location });
    cleanup.push(bootstrap.close);
    const initialRevision =
      scenario === "cas-put" ?
        success(
          await bootstrap.put({
            id: seed,
            resource: { type: traceType, body: "seed" },
            context: { cause: "seed" },
            guards: { expect: { kind: "absent" } },
          }),
        ).value.rev
      : undefined;
    const initial = await readDurable(bootstrap, scenario);

    const staged: Caller[] = [];
    async function open(caller: Caller) {
      const store = await engine.open({
        location,
        beforeCommit() {
          staged.push(caller);
          if (delivery[caller] === "rollback") throw injected;
        },
      });
      cleanup.push(store.close);
      return store;
    }
    function invoke(store: BdpStore, caller: Caller): Promise<WriteResult> {
      const context = { cause: caller };
      const resource = { type: traceType, body: caller };
      return scenario === "keyed-create" ?
          store.create({
            requestedId: {
              kind: "exact",
              value: resourceIdSchema.parse(caller),
            },
            resource,
            context: { ...context, idempotencyKey: "race-shared-key" },
          })
        : store.put({
            id: seed,
            resource,
            context,
            guards: {
              expect: {
                kind: "revision",
                revision: requireDefined(
                  initialRevision,
                  "CAS seed revision missing",
                ),
              },
            },
          });
    }
    const [a, b] = await Promise.all([open("a"), open("b")]);
    const stores = { a, b };
    const settled = await Promise.allSettled([
      invoke(stores[first], first),
      invoke(stores[other], other),
    ]);
    const afterRace = await readDurable(bootstrap, scenario);
    expect(afterRace.changes.slice(0, initial.changes.length)).toEqual(
      initial.changes,
    );

    function observed(
      caller: Caller,
      result: PromiseSettledResult<WriteResult>,
    ): Client {
      if (result.status === "rejected") {
        const error: unknown = result.reason;
        expect(delivery[caller]).toBe("rollback");
        expect(
          error === injected ||
            (error instanceof AppError && error.cause === injected),
        ).toBe(true);
        expect(staged).toContain(caller);
        return client("retryable", noWrite("rollback"));
      }
      if (delivery[caller] === "lost")
        return client("retryable", noWrite("lost"));
      return client("done", afterRace.observe(result.value));
    }

    const delivered = {
      [first]: observed(first, settled[0]),
      [other]: observed(other, settled[1]),
    };
    await Promise.all(cleanup.splice(0).map((close) => close()));
    const reopened = await engine.open({ location });
    cleanup.push(reopened.close);
    let durable = await readDurable(reopened, scenario);
    expect(durable.changes).toEqual(afterRace.changes);

    const retryObservations: Readonly<{
      caller: Caller;
      result: Client;
      commits: Caller[];
    }>[] = [];
    for (const caller of direction) {
      const previous = requireDefined(
        delivered[caller],
        "Caller outcome missing",
      );
      if (previous.phase !== "retryable") continue;
      const result = await invoke(reopened, caller);
      const after = await readDurable(reopened, scenario);
      expect(after.changes.slice(0, durable.changes.length)).toEqual(
        durable.changes,
      );
      durable = after;
      retryObservations.push({
        caller,
        result: client("done", after.observe(result)),
        commits: after.commits,
      });
    }

    function serial(order: readonly [Caller, Caller]): Observation[] {
      const idle = client("idle", noWrite(""));
      const clients = { a: idle, b: idle };
      const trace: Observation[] = [
        {
          state: {
            scenario,
            commits: initial.commits,
            clients: { ...clients },
          },
        },
      ];
      for (const caller of direction) {
        clients[caller] = client("pending", noWrite(""));
        trace.push({
          action: "Start",
          params: [caller],
          state: { clients: { ...clients } },
        });
      }
      for (const caller of order) {
        clients[caller] = requireDefined(
          delivered[caller],
          "Caller outcome missing",
        );
        trace.push({
          action: "Finish",
          params: [caller, delivery[caller]],
          state: { clients: { ...clients } },
        });
      }
      trace.push({ action: "Observe", state: { commits: afterRace.commits } });
      trace.push({ action: "Restart", state: { commits: afterRace.commits } });
      for (const { caller, result, commits } of retryObservations) {
        clients[caller] = result;
        trace.push({
          action: "Retry",
          params: [caller],
          state: { clients: { ...clients }, commits },
        });
      }
      return trace;
    }
    return {
      candidates: [serial(direction), serial([other, first])],
      commits: durable.commits,
    };
  } finally {
    await Promise.all(cleanup.map((close) => close()));
    await rm(dir, { recursive: true, force: true });
  }
}
