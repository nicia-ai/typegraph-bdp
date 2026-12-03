import "./commit-race-conformance.ts";
import "./pagination-conformance.ts";

import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import type { Observation } from "everystate";
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import type { TypeGraphStore } from "../../src/adapters/typegraph.ts";
import { AppError } from "../../src/errors.ts";
import { parseJsonWith } from "../../src/parsing.ts";
import type { BdpStore } from "../../src/store.ts";
import { scaledRuns } from "./property-budget.ts";
import { type TraceCommand, traceStore } from "./resource-lifecycle-trace.ts";
import {
  computeSpecLock,
  hashTypeScriptTokens,
  SPEC_SOURCES,
  specLockSchema,
} from "./spec-lock.ts";
import { storageEngines } from "./storage-engines.ts";
import { type Mutation, tlaModel } from "./tla-model.ts";

const repoRoot = resolve(import.meta.dirname, "../..");
const specsDir = resolve(repoRoot, "specs");
const model = tlaModel("ResourceLifecycle");
const { source, config } = model;
const tracesConfig = config.replace("MaxRev = 3", "MaxRev = 25");

const apiActions = {
  create: ["Create"],
  put: ["Put", "Claim"],
  patch: ["Patch"],
  delete: ["Delete"],
  get: ["Get"],
  list: ["List"],
  revisions: ["Revisions"],
  pull: ["Pull"],
  configureIntrinsics: ["ConfigureIntrinsics"],
} as const satisfies Readonly<Record<keyof BdpStore, ReadonlyArray<string>>>;

type Adapter = TypeGraphStore;
const adapterActions = {
  ...apiActions,
  close: ["Restart"],
} as const satisfies Readonly<Record<keyof Adapter, ReadonlyArray<string>>>;

function conformance(trace: Observation[]) {
  const result = model.match(trace, tracesConfig);
  return {
    status: result.status,
    matched: result.matched,
    diagnostic:
      result.status === "conforms" ?
        undefined
      : {
          message: result.message,
          failed: result.failed,
          nearest: result.nearest,
        },
  };
}

describe("ResourceLifecycle exhaustive checks", () => {
  it("exhausts the durable state space and covers every API and adapter action", () => {
    const result = model.explore();
    expect(result).toMatchObject({ status: "ok", queue: 0 });
    expect(result.distinct).toBeGreaterThan(400);
    for (const action of new Set(Object.values(adapterActions).flat())) {
      expect(source).toMatch(new RegExp(`^${action}(?:\\(.*\\))? ==`, "m"));
    }
  }, 30_000);

  const mutations: ReadonlyArray<Mutation> = [
    {
      name: "TypeOK",
      status: "invariant",
      before: "Append(@, value)",
      after: "Append(@, 3)",
    },
    {
      name: "ExactlyOneEvent",
      status: "invariant",
      before:
        "events' = Append(events, [id |-> id, rev |-> Head(id) + 1,\n                                    kind |-> Disposition(id, value)])",
      after: "UNCHANGED events",
    },
    {
      name: "PermanentRetirement",
      status: "invariant",
      before:
        'ELSE IF verb # "put" /\\ Head(id) = 0 THEN Reject("resource-not-found")',
      after:
        'ELSE IF verb = "patch" /\\ Head(id) = 0 THEN Reject("resource-not-found")',
    },
    {
      name: "ReplayPointsToCreation",
      status: "invariant",
      before: "IF bind THEN id ELSE replay",
      after: "IF bind THEN CHOOSE other \\in Ids : other # id ELSE replay",
    },
    {
      name: "AppendOnly",
      status: "action-property",
      before: "Append(@, value)",
      after:
        "Append(IF Head(id) = 0 THEN @ ELSE [@ EXCEPT ![1] = 2 - history[id][1] + 1], value)",
    },
    {
      name: "SilentWithoutCommit",
      status: "action-property",
      before: 'Reply("ok", id, Head(id) + 1, Len(events) + 1, 0)',
      after: 'Reply("ok", id, Head(id) + 1, 0, 0)',
    },
    {
      name: "DeleteIsIdempotent",
      status: "action-property",
      before: "ELSE IF preview THEN Keep(id, 0)",
      after: "ELSE IF preview THEN Keep(id, Head(id))",
    },
    {
      name: "ClaimNeverReuses",
      status: "action-property",
      before: 'IF claim /\\ Head(id) > 0 THEN Reject("identity-taken")',
      after: 'IF claim /\\ Head(id) > 0 THEN Reject("resource-erased")',
    },
    {
      name: "CasRejectsStale",
      status: "action-property",
      before:
        'ELSE IF expected # 0 /\\ expected # Head(id) THEN Reject("revision-mismatch")',
      after: 'ELSE IF FALSE THEN Reject("revision-mismatch")',
    },
    {
      name: "StateGuardRejects",
      status: "action-property",
      before: 'THEN Reject("precondition-failed")',
      after: "THEN Keep(id, Head(id))",
    },
    {
      name: "IdenticalWriteIsSilent",
      status: "action-property",
      before:
        "ELSE IF Head(id) > 0 /\\ history[id][Head(id)] = value THEN Keep(id, Head(id))",
      after:
        "ELSE IF Head(id) > 0 /\\ history[id][Head(id)] = value THEN Stage(id, value, FALSE, fail)",
    },
    {
      name: "RollbackIsSilent",
      status: "action-property",
      before: 'IF fail THEN Reject("rollback")',
      after: 'IF FALSE THEN Reject("rollback")',
    },
    {
      name: "ReplayReturnsOriginal",
      status: "action-property",
      before: 'IF keyed /\\ replay # "" THEN Keep(replay, 1)',
      after: 'IF keyed /\\ replay # "" THEN Keep(id, 1)',
    },
    {
      name: "PinnedRead",
      status: "action-property",
      before: 'Reply("ok", id, at, 0, history[id][at])',
      after: 'Reply("ok", id, Head(id), 0, history[id][Head(id)])',
    },
    {
      name: "PinnedRead",
      status: "action-property",
      before: "owner # id \\/ rev > Head(id)",
      after: "rev > Head(id)",
    },
  ];

  it.each(mutations)("rejects a mutant with $name", (mutation) => {
    expect(model.checkMutant(mutation)).toMatchObject({
      name: mutation.name,
      status: mutation.status,
    });
  });

  it("finds resurrection only once a third revision is in bounds", () => {
    const resurrection: Mutation = {
      name: "PermanentRetirement",
      status: "invariant",
      before:
        'ELSE IF verb # "delete" /\\ Retired(id) THEN Reject("resource-erased")',
      after:
        'ELSE IF verb # "delete" /\\ Retired(id) /\\ Head(id) # 2 THEN Reject("resource-erased")',
    };
    expect(
      model.checkMutant(resurrection, (focused) =>
        focused.replace("MaxRev = 3", "MaxRev = 2"),
      ),
    ).toMatchObject({ status: "ok", queue: 0 });
    expect(model.checkMutant(resurrection)).toMatchObject({
      status: "invariant",
      name: "PermanentRetirement",
    });
  });
});

describe("ResourceLifecycle source lock", () => {
  it("locks all non-trivia AST tokens for the modeled protocol", () => {
    const raw = readFileSync(resolve(specsDir, "spec-lock.json"), "utf8");
    const result = parseJsonWith(raw, specLockSchema);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(
      computeSpecLock(repoRoot),
      "Review the spec and trace tests, then run pnpm spec:lock.",
    ).toEqual(result.value);
  });

  it("detects changed real source tokens and ignores comments and whitespace", async () => {
    const realSource = await readFile(
      resolve(repoRoot, SPEC_SOURCES.ResourceLifecycle[0]),
      "utf8",
    );
    const hash = hashTypeScriptTokens(realSource);
    expect(hashTypeScriptTokens(`// detached comment\n\n${realSource}\n`)).toBe(
      hash,
    );
    expect(hashTypeScriptTokens(`${realSource}\nvoid 1;\n`)).not.toBe(hash);

    // The same scanner must preserve context-sensitive tokens in regexes and templates.
    const trickySource =
      'export function f(x: Record<string, Array<string>>) { return /https?:\\/\\//.test(`x${x["y"]}`); }';
    const withTrivia = trickySource
      .replace(">>)", "> >)")
      .replace("return", "return /* trivia */");
    expect(hashTypeScriptTokens(withTrivia)).toBe(
      hashTypeScriptTokens(trickySource),
    );
  });
});

describe.each(storageEngines)(
  "ResourceLifecycle $name trace conformance",
  (engine) => {
    it("matches all observed outcomes, including four staged rollbacks and durable reopen", async () => {
      const dir = await mkdtemp(join(tmpdir(), "typegraph-bdp-trace-"));
      try {
        const trace = await traceStore({
          engine,
          location: join(dir, "trace"),
          commands: [
            { kind: "delete", id: "a" },
            { kind: "create", id: "a", value: 1, keyed: true, fail: true },
            { kind: "get", id: "a" },
            { kind: "restart" },
            { kind: "create", id: "b", value: 2, keyed: true },
            { kind: "create", id: "a", value: 1, keyed: true },
            { kind: "claim", id: "a", value: 1 },
            { kind: "put", id: "a", value: 1, expected: 1, fail: true },
            { kind: "put", id: "a", value: 1, expected: 2 },
            { kind: "patch", id: "a", value: 2, expected: 1, condition: 2 },
            {
              kind: "patch",
              id: "a",
              value: 2,
              expected: 1,
              condition: 1,
              fail: true,
            },
            { kind: "restart" },
            { kind: "patch", id: "a", value: 2, expected: 1, condition: 1 },
            { kind: "patch", id: "a", value: 2, expected: 2, fail: true },
            { kind: "put", id: "a", value: 1, expected: 2, fail: true },
            { kind: "put", id: "a", value: 1, expected: 2 },
            { kind: "delete", id: "a", expected: 3, fail: true },
            { kind: "restart" },
            { kind: "delete", id: "a", expected: 3, preview: true },
            { kind: "delete", id: "a", expected: 3 },
            { kind: "claim", id: "a", value: 2 },
            { kind: "create", id: "a", value: 2 },
            { kind: "put", id: "a", value: 2 },
            { kind: "patch", id: "a", value: 2 },
            { kind: "delete", id: "a", expected: 3 },
            { kind: "delete", id: "a", expected: 4 },
            { kind: "get", id: "a" },
            { kind: "get", id: "a", expected: 1 },
            { kind: "get", id: "a", expected: 4 },
            { kind: "get", id: "a", expected: 1, revisionOwner: "b" },
            { kind: "get", id: "a", expected: 5 },
            { kind: "delete", id: "b" },
            { kind: "restart" },
            { kind: "create", id: "a", value: 1, keyed: true },
          ],
        });
        expect(conformance(trace)).toEqual({
          status: "conforms",
          matched: trace.length,
          diagnostic: undefined,
        });
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("matches random successful, rejected, and failed commands in their recorded order", async () => {
      const id = fc.constantFrom("a" as const, "b" as const);
      const value = fc.constantFrom(1 as const, 2 as const);
      const expected = fc.integer({ min: 0, max: 4 });
      const condition = fc.option(value, { nil: undefined });
      const fail = fc.boolean();
      const commands: fc.Arbitrary<TraceCommand> = fc.oneof(
        fc.record({
          kind: fc.constant("create" as const),
          id,
          value,
          fail,
          keyed: fc.boolean(),
        }),
        fc.record({ kind: fc.constant("claim" as const), id, value, fail }),
        fc
          .record(
            {
              kind: fc.constantFrom("put" as const, "patch" as const),
              id,
              value,
              fail,
              expected,
              condition,
            },
            {
              requiredKeys: ["kind", "id", "value", "fail", "expected"],
            },
          )
          .map(({ condition: maybeCondition, ...rest }) => ({
            ...rest,
            ...(maybeCondition === undefined ?
              {}
            : { condition: maybeCondition }),
          })),
        fc.record({
          kind: fc.constant("delete" as const),
          id,
          fail,
          expected,
          preview: fc.boolean(),
        }),
        fc.record({
          kind: fc.constant("get" as const),
          id,
          expected,
          revisionOwner: id,
        }),
      );

      await fc.assert(
        fc.asyncProperty(
          fc.array(commands, { minLength: 1, maxLength: 25 }),
          async (sequence) => {
            const trace = await traceStore({ engine, commands: sequence });
            expect(conformance(trace)).toEqual({
              status: "conforms",
              matched: trace.length,
              diagnostic: undefined,
            });
          },
        ),
        { numRuns: scaledRuns({ ci: 30, local: 50 }, engine.traceRunScale) },
      );
    }, 30_000);

    it("rejects a trace that claims a committed revision with no changefeed event", async () => {
      const trace = await traceStore({
        engine,
        commands: [{ kind: "create", id: "a", value: 1 }],
      });
      expect(conformance(trace)).toEqual({
        status: "conforms",
        matched: trace.length,
        diagnostic: undefined,
      });
      const [initial, committed] = trace;
      if (initial === undefined || committed === undefined)
        throw new AppError("internal", "Trace missing an observation");
      // The request state already pins the inputs. Omitting the redundant argument list keeps
      // everystate's mismatch diagnostics on the bounded action search.
      const { params: _params, ...committedWithoutParams } = committed;
      const verdict = model.match([
        initial,
        {
          ...committedWithoutParams,
          state: { ...committed.state, events: [] },
        },
      ]);
      expect(verdict).toMatchObject({
        status: "mismatch",
        matched: 1,
        line: 2,
      });
    });
  },
);
