import type { Observation } from "everystate";
import { expect } from "vitest";
import { z } from "zod";

import type { TypeGraphStore } from "../../src/adapters/typegraph.ts";
import {
  type Fault,
  isLive,
  type Resource,
  resourceSchema,
} from "../../src/contracts.ts";
import type { Reply as CallReply } from "../../src/contracts/calls.ts";
import type { ChangeEvent } from "../../src/contracts/transfer.ts";
import { AppError } from "../../src/errors.ts";
import { assertNever, requireDefined, type Result } from "../../src/result.ts";
import {
  core,
  coreOperation,
  exported,
  idOf,
  problemCode,
  resourceOf,
  send,
  valueOf,
  wholeLog,
} from "./core-calls.ts";
import {
  fullPage,
  type StorageEngine,
  success,
  withScratchLocation,
} from "./storage-engines.ts";
import { expectExtends } from "./tla-model.ts";

export const raceCallers = ["a", "b"] as const;
export const raceScenarios = [
  "keyed-create",
  "key-conflict",
  "guarded-update",
] as const;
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
type CallOutcome = Result<CallReply, Fault>;

const TARGET = "target";
const SHARED = "shared";
const SEED = "seed";
const raceType = "race-trace";
const raceKey = "race-shared-key";
const authorSchema = z.object({ by: z.enum([...raceCallers, SHARED]) });
const bodyBy = (by: string) => ({ by });
const injected = new AppError(
  "internal",
  "Race injected at the pre-commit boundary",
);

const noWrite = (code: string): Reply => ({ code, id: "", rev: 0, tx: 0 });
const client = (phase: string, response: Reply): Client => ({
  phase,
  response,
});

// The call each caller makes, and makes again unchanged when it retries.
function invoke(
  store: TypeGraphStore,
  input: Readonly<{ scenario: Scenario; caller: Caller; seed?: Resource }>,
): Promise<CallOutcome> {
  const { scenario, caller, seed } = input;
  const keyedCreate = (id: string, body: string) =>
    send(store, coreOperation("create"), {
      arguments: {
        type: raceType,
        body: bodyBy(body),
        requestedId: { kind: "exact", value: id },
      },
      idempotencyKey: raceKey,
    });
  switch (scenario) {
    case "keyed-create":
      return keyedCreate(TARGET, SHARED);
    case "key-conflict":
      return keyedCreate(caller, caller);
    case "guarded-update":
      return core(store, "update", {
        target: { id: TARGET },
        body: { kind: "replace", value: bodyBy(caller) },
        ifRevision: requireDefined(seed, "The race has no seed").id.rev,
      });
    default:
      return assertNever(scenario);
  }
}

const writtenBy = (event: ChangeEvent): ReadonlyArray<Resource> =>
  event.kind === "created" ? [event.representation]
  : event.kind === "updated" ? [event.content.representation]
  : [];

// Everything the race left behind, checked against every other read.
async function readDurable(store: TypeGraphStore, scenario: Scenario) {
  const events = await wholeLog(store);
  for (const [index, event] of events.entries())
    expect(event.ordinal).toBe(index + 1);
  const written = events.flatMap(writtenBy);
  const entered = events.filter(({ kind }) => kind === "call-enter").length;
  expect(events).toHaveLength(2 * entered + written.length);

  const seeds = scenario === "guarded-update" ? 1 : 0;
  const commits = written
    .slice(seeds)
    .map(({ body }) => authorSchema.parse(body).by);
  for (const id of [TARGET, ...raceCallers]) {
    const expected = written.filter((resource) => resource.id.id === id);
    const history = await store.revisions({ ...fullPage, id: idOf(id) });
    const current = await store.get({ id: idOf(id) });
    if (expected.length === 0) {
      const missing = { ok: false, error: { code: "resource-not-found" } };
      expect(history).toMatchObject(missing);
      expect(current).toMatchObject(missing);
    } else {
      expect(success(history).items).toEqual(expected);
      expect(success(current)).toEqual(expected.at(-1));
    }
  }
  const heads = await exported(store, false);
  expect(heads.every(isLive)).toBe(true);
  expect(heads).toEqual([
    ...new Map(written.map((resource) => [resource.id.id, resource])).values(),
  ]);
  return {
    events,
    commits,
    calls: entered - seeds,
    observe(result: CallOutcome): Reply {
      const code = problemCode(result);
      if (code !== undefined) return noWrite(code);
      const { id } = resourceOf(result);
      const revisions = written.filter((resource) => resource.id.id === id.id);
      const at = revisions.findIndex((resource) => resource.id.rev === id.rev);
      expect(at).toBeGreaterThanOrEqual(0);
      const { transaction } = success(result);
      const commit = events.find(
        (event) => "transaction" in event && event.transaction === transaction,
      );
      return {
        code: "ok",
        id: id.id,
        rev: at + 1,
        tx: requireDefined(commit, "The log lacks a commit").ordinal,
      };
    },
  };
}

export async function traceRacingCommits(options: RaceOptions): Promise<
  Readonly<{
    candidates: [Observation[], Observation[]];
    commits: ReadonlyArray<string>;
  }>
> {
  const { engine, scenario, first, delivery } = options;
  const other = first === "a" ? "b" : "a";
  const direction = [first, other] as const;
  return withScratchLocation(async (location) => {
    const cleanup: (() => Promise<void>)[] = [];
    try {
      const bootstrap = await engine.open({ location });
      cleanup.push(bootstrap.close);
      const seed =
        scenario === "guarded-update" ?
          resourceSchema.parse(
            valueOf(
              await core(bootstrap, "create", {
                type: raceType,
                body: bodyBy(SEED),
                requestedId: { kind: "exact", value: TARGET },
              }),
            ),
          )
        : undefined;
      const request = {
        scenario,
        ...(seed === undefined ? {} : { seed }),
      };
      const initial = await readDurable(bootstrap, scenario);

      const staged: Caller[] = [];
      async function open(caller: Caller): Promise<TypeGraphStore> {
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
      const [a, b] = await Promise.all([open("a"), open("b")]);
      const stores = { a, b };
      const settled = await Promise.allSettled([
        invoke(stores[first], { ...request, caller: first }),
        invoke(stores[other], { ...request, caller: other }),
      ]);
      const afterRace = await readDurable(bootstrap, scenario);
      expectExtends(initial.events, afterRace.events, "Change log");

      function observed(
        caller: Caller,
        result: PromiseSettledResult<CallOutcome>,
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
      expect(durable.events).toEqual(afterRace.events);

      const retries: Readonly<{
        caller: Caller;
        result: Client;
        commits: ReadonlyArray<string>;
        calls: number;
      }>[] = [];
      for (const caller of direction) {
        const previous = requireDefined(
          delivered[caller],
          "Caller outcome missing",
        );
        if (previous.phase !== "retryable") continue;
        const result = await invoke(reopened, { ...request, caller });
        const after = await readDurable(reopened, scenario);
        expectExtends(durable.events, after.events, "Change log");
        durable = after;
        retries.push({
          caller,
          result: client("done", after.observe(result)),
          commits: after.commits,
          calls: after.calls,
        });
      }

      function serial(order: readonly [Caller, Caller]): Observation[] {
        const idle = client("idle", noWrite(""));
        const clients = { a: idle, b: idle };
        const { commits, calls } = initial;
        const trace: Observation[] = [
          { state: { scenario, commits, calls, clients: { ...clients } } },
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
        const settledState = {
          commits: afterRace.commits,
          calls: afterRace.calls,
        };
        trace.push({ action: "Observe", state: settledState });
        trace.push({ action: "Restart", state: settledState });
        for (const { caller, result, ...state } of retries) {
          clients[caller] = result;
          trace.push({
            action: "Retry",
            params: [caller],
            state: { clients: { ...clients }, ...state },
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
    }
  });
}
