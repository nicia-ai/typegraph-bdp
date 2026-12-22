import type { Observation } from "everystate";
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import type { TypeGraphStore } from "../../src/adapters/typegraph.ts";
import { requireDefined } from "../../src/result.ts";
import {
  raceCallers,
  raceDeliveries,
  raceScenarios,
  traceRacingCommits,
} from "./commit-race-trace.ts";
import { scaledRuns } from "./property-budget.ts";
import { storageEngines } from "./storage-engines.ts";
import {
  type ActionsOf,
  conforms,
  describeModelChecks,
  type Mutation,
  tlaModel,
} from "./tla-model.ts";

const model = tlaModel("CommitRace");

const storeActions = {
  call: ["Start", "Finish", "Retry"],
  get: ["Observe"],
  changes: ["Observe"],
  export: ["Observe"],
  revisions: ["Observe"],
  close: ["Restart"],
} as const satisfies ActionsOf<
  keyof Pick<
    TypeGraphStore,
    "call" | "get" | "changes" | "export" | "revisions" | "close"
  >
>;

const APPENDS = "IF wins THEN Append(commits, Author(caller)) ELSE commits";
const mutations = [
  {
    name: "AtMostOneCommit",
    before: APPENDS,
    after: "Append(commits, Author(caller))",
  },
  {
    name: "CommitIsDurable",
    before: APPENDS,
    after:
      "IF wins THEN Append(commits, Author(caller)) ELSE <<Author(caller)>>",
  },
  {
    name: "CommitIsDurable",
    before: APPENDS,
    after:
      'IF wins /\\ publish # "lost" THEN Append(commits, Author(caller)) ELSE commits',
  },
  {
    name: "LogsAcceptedCalls",
    before: "IF accepted THEN calls + 1 ELSE calls",
    after: "calls + 1",
  },
  {
    name: "LogsAcceptedCalls",
    before: "IF accepted THEN calls + 1 ELSE calls",
    after: "IF wins THEN calls + 1 ELSE calls",
  },
  {
    name: "DeliveryMatches",
    before: "IF commits[1] = Author(caller) THEN Committed(commits[1])",
    after: "IF TRUE THEN Committed(commits[1])",
  },
  {
    name: "DeliveryMatches",
    before: "IF commits[1] = Author(caller) THEN",
    after: "IF FALSE THEN",
  },
] as const satisfies ReadonlyArray<Mutation>;

describeModelChecks({
  model,
  distinct: 77,
  actionMaps: [storeActions],
  mutations,
});

// The race shows only its outcome, so each of the two serial orders is a
// candidate trace; at least one must conform.
const conforming = (candidates: ReadonlyArray<Observation[]>) =>
  candidates.filter((trace) => {
    const { status, matched } = model.match(trace);
    return status === "conforms" && matched === trace.length;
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
        // Identical requests leave nothing that tells the two orders apart.
        expect(conforming(candidates)).toHaveLength(
          scenario === "keyed-create" ? 2 : 1,
        );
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
      for (const trace of candidates)
        expect(model.match(trace)).toEqual(conforms(trace));
      expect(commits).toEqual(["shared"]);
    });

    it("rejects serializations that count the lost response and retry as two commits", async () => {
      const { candidates, commits } = await traceRacingCommits({
        engine,
        scenario: "keyed-create",
        first: "a",
        delivery: { a: "lost", b: "lost" },
      });
      const trace = requireDefined(
        conforming(candidates)[0],
        "No permitted serialization for unmodified trace",
      );
      const retryAt = trace.findIndex((entry) => entry.action === "Retry");
      expect(retryAt).toBeGreaterThan(0);
      const forged = trace.map((entry, index) =>
        index === retryAt ?
          {
            ...entry,
            state: { ...entry.state, commits: [...commits, ...commits] },
          }
        : entry,
      );
      expect(model.match(forged)).toMatchObject({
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
            expect(conforming(candidates).length).toBeGreaterThan(0);
            expect(commits).toHaveLength(1);
          },
        ),
        { numRuns: scaledRuns({ ci: 10, local: 18 }, engine.traceRunScale) },
      );
    });
  },
);
