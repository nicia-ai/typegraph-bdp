import fc from "fast-check";
import { describe, expect, it } from "vitest";

import type { TypeGraphStore } from "../../src/adapters/typegraph.ts";
import { requireDefined } from "../../src/result.ts";
import type { BdpStore } from "../../src/store.ts";
import {
  raceCallers,
  raceDeliveries,
  raceScenarios,
  traceRacingCommits,
} from "./commit-race-trace.ts";
import { scaledRuns } from "./property-budget.ts";
import { storageEngines } from "./storage-engines.ts";
import { type Mutation, tlaModel } from "./tla-model.ts";

const model = tlaModel("CommitRace");
type Adapter = TypeGraphStore;
const actionMap = {
  create: ["Start", "Finish", "Retry"],
  put: ["Start", "Finish", "Retry"],
  get: ["Observe"],
  pull: ["Observe"],
  list: ["Observe"],
  revisions: ["Observe"],
  close: ["Restart"],
} as const satisfies Readonly<
  Record<
    | keyof Pick<
        BdpStore,
        "create" | "put" | "get" | "pull" | "list" | "revisions"
      >
    | keyof Pick<Adapter, "close">,
    ReadonlyArray<string>
  >
>;

const mutations = [
  {
    name: "AtMostOneCommit",
    status: "invariant",
    before: "IF wins THEN Append(commits, caller) ELSE commits",
    after: "Append(commits, caller)",
  },
  {
    name: "CommitIsDurable",
    status: "action-property",
    before: "IF wins THEN Append(commits, caller) ELSE commits",
    after: "IF wins THEN Append(commits, caller) ELSE <<caller>>",
  },
  {
    name: "CommitIsDurable",
    status: "action-property",
    before: "IF wins THEN Append(commits, caller) ELSE commits",
    after:
      'IF wins /\\ publish # "lost" THEN Append(commits, caller) ELSE commits',
  },
  {
    name: "DeliveryMatches",
    status: "action-property",
    before: 'Reply("ok", commits[1], 1, 0)',
    after: 'Reply("ok", caller, 1, 0)',
  },
] as const satisfies ReadonlyArray<Mutation>;

describe("CommitRace model", () => {
  it("exhausts both arrival orders and verifies the raced port actions", () => {
    expect(model.explore()).toMatchObject({
      status: "ok",
      queue: 0,
      distinct: 58,
    });
    for (const action of new Set(Object.values(actionMap).flat())) {
      expect(model.source).toMatch(
        new RegExp(`^${action}(?:\\(.*\\))? ==`, "mu"),
      );
    }
  });

  it.each(mutations)("rejects a mutant with $name ($after)", (mutation) => {
    expect(model.checkMutant(mutation)).toMatchObject({
      name: mutation.name,
      status: mutation.status,
    });
  });
});

describe.each(storageEngines.filter((engine) => engine.concurrentStores))(
  "CommitRace $name conformance",
  (engine) => {
    it.each(raceScenarios)(
      "matches one allowed serial order for %s and a lost response",
      async (scenario) => {
        const { candidates, commits } = await traceRacingCommits({
          engine,
          scenario,
          first: "a",
          delivery: { a: "lost", b: "lost" },
        });
        const results = candidates.map((trace) => model.match(trace));
        const accepted = results.filter(
          (result) => result.status === "conforms",
        );
        expect({ results, accepted }).toMatchObject({
          accepted: [
            expect.objectContaining({
              status: "conforms",
              matched: candidates[0].length,
              ignored: 0,
            }),
          ],
        });
        expect(commits).toHaveLength(1);
      },
    );

    it("retries staged rollbacks without publishing a ghost winner", async () => {
      const { candidates, commits } = await traceRacingCommits({
        engine,
        scenario: "keyed-create",
        first: "b",
        delivery: { a: "rollback", b: "rollback" },
      });
      const results = candidates.map((trace) => model.match(trace));
      for (const result of results) {
        expect(result).toMatchObject({
          status: "conforms",
          matched: candidates[0].length,
          ignored: 0,
        });
      }
      expect(commits).toEqual(["b"]);
    });

    it("rejects serializations that count the lost response and retry as two commits", async () => {
      const { candidates, commits } = await traceRacingCommits({
        engine,
        scenario: "keyed-create",
        first: "a",
        delivery: { a: "lost", b: "lost" },
      });
      const trace = requireDefined(
        candidates.find(
          (candidate) => model.match(candidate).status === "conforms",
        ),
        "No permitted serialization for unmodified trace",
      );
      const retryAt = trace.findIndex((entry) => entry.action === "Retry");
      expect(retryAt).toBeGreaterThan(0);
      const bad = trace.map((entry, index) =>
        index === retryAt ?
          {
            ...entry,
            state: { ...entry.state, commits: [...commits, ...commits] },
          }
        : entry,
      );
      expect(model.match(bad)).toMatchObject({
        status: "mismatch",
        matched: retryAt,
      });
    });

    it("matches generated caller ordering and delivery outcomes", async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.record({
            scenario: fc.constantFrom(...raceScenarios),
            first: fc.constantFrom(...raceCallers),
            delivery: fc.record({
              a: fc.constantFrom(...raceDeliveries),
              b: fc.constantFrom(...raceDeliveries),
            }),
          }),
          async (options) => {
            const { candidates, commits } = await traceRacingCommits({
              engine,
              ...options,
            });
            const results = candidates.map((trace) => model.match(trace));
            expect(results).toContainEqual(
              expect.objectContaining({
                status: "conforms",
                matched: candidates[0].length,
                ignored: 0,
              }),
            );
            expect(commits).toHaveLength(1);
          },
        ),
        { numRuns: scaledRuns({ ci: 10, local: 18 }, engine.traceRunScale) },
      );
    }, 20_000);
  },
);
