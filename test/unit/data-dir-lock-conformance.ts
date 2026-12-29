import fc from "fast-check";
import { describe, expect, it } from "vitest";

import type * as dataDirLock from "../../src/adapters/typegraph/data-dir-lock.ts";
import {
  type DataDirLock,
  LOCK_STEPS,
  type LockHost,
  type LockStep,
} from "../../src/adapters/typegraph/data-dir-lock.ts";
import { AppError } from "../../src/errors.ts";
import { requireDefined } from "../../src/result.ts";
import {
  type LockProc,
  lockProcs,
  type LockSimulation,
  type LockTrace,
  simulateLock,
  stepActions,
} from "./data-dir-lock-trace.ts";
import { propertyRuns } from "./property-budget.ts";
import {
  type ActionsOf,
  conforms,
  describeModelChecks,
  type Mutation,
  tlaModel,
} from "./tla-model.ts";

const model = tlaModel("DataDirLock");
function expectConforms({ trace, constants }: LockTrace): void {
  expect(model.match(trace, constants)).toEqual(conforms(trace));
}

const hostActions = {
  pid: ["Begin", "Restart"],
  isRunning: ["Probe"],
  mintToken: ["Begin", "Probe"],
  publish: ["Publish", "Succeed"],
  read: ["Inspect", "Follow", "Verify", "Confirm"],
  remove: ["Evict", "Tidy", "Remove"],
} as const satisfies ActionsOf<keyof LockHost>;
const apiActions = {
  acquireDataDirLock: [
    "Begin",
    "Publish",
    "Inspect",
    "Probe",
    "Succeed",
    "Follow",
    "Verify",
    "Evict",
    "Tidy",
  ],
} as const satisfies ActionsOf<
  keyof Pick<typeof dataDirLock, "acquireDataDirLock">
>;
const lockActions = {
  release: ["Close", "Confirm", "Remove"],
} as const satisfies ActionsOf<keyof DataDirLock>;
const processActions = {
  crash: ["Crash", "Restart"],
} as const satisfies ActionsOf<keyof Pick<LockSimulation, "crash">>;

// The protocol this one replaced: open("wx") then write the pid, read an empty holder as
// pid 0 and so as dead, reclaim by unlinking, and release unconditionally.
const pidlessCreate = [
  {
    before: `THEN /\\ lock' = token[p]\n          /\\ Go(p, "held")`,
    after: `THEN /\\ lock' = Unreadable\n          /\\ Go(p, "write")`,
  },
  {
    before: "Next ==",
    after: `Write(p) ==\n  /\\ pc[p] = "write"\n  /\\ lock' = token[p]\n  /\\ Go(p, "held")\n  /\\ UNCHANGED <<inc, locals, succ, owner, next>>\n\nNext ==`,
  },
  { before: "\\/ Close(p)", after: "\\/ Write(p) \\/ Close(p)" },
] as const;
const racingEvict = {
  before: `  /\\ lock' = None\n  /\\ Go(p, "tidy")`,
  after: `  /\\ lock' = None\n  /\\ Go(p, IF chain[p] = <<>> THEN "publish" ELSE "tidy")`,
} as const;
const racingReclaim = [
  {
    before: "     ELSE /\\ IF chain[p] = <<>>",
    after: `     ELSE IF TRUE THEN Go(p, "evict") /\\ UNCHANGED <<locals, owner, next>>\n     ELSE /\\ IF chain[p] = <<>>`,
  },
  racingEvict,
] as const;
const unreadableIsDead = {
  before: 'ELSE IF lock = Unreadable THEN Settle(p, "refused")',
  after: 'ELSE IF lock = Unreadable THEN Go(p, "evict") /\\ UNCHANGED locals',
} as const;
const unguardedRelease = {
  before: 'IF lock = token[p] THEN Go(p, "remove")',
  after: 'IF TRUE THEN Go(p, "remove")',
} as const;
const unverifiedEvict = {
  before: 'Go(p, IF lock = root[p] THEN "evict" ELSE "tidy")',
  after: 'Go(p, "evict")',
} as const;

const mutations = [
  {
    name: "TypeOK",
    before: "![Head(chain[p])] = None]",
    after: "![Head(chain[p])] = Unreadable]",
  },
  {
    // (a) A holder that has created the lock but not yet written its pid is read as dead.
    name: "AtMostOneHolder",
    ...requireDefined(pidlessCreate[0], "pidless create"),
    alongside: [...pidlessCreate.slice(1), unreadableIsDead, racingEvict],
  },
  {
    // (b) Two reclaimers read the same dead pid; the second unlinks the first's fresh lock.
    name: "AtMostOneHolder",
    ...racingReclaim[0],
    alongside: [racingReclaim[1]],
  },
  {
    name: "LiveHolderKept",
    ...racingReclaim[0],
    alongside: [racingReclaim[1]],
  },
  {
    // (c) After (b), the first holder's release unlinks the second's lock.
    name: "ReleaseOwnOnly",
    ...unguardedRelease,
    alongside: racingReclaim,
  },
  {
    // rename(2) would replace an existing lock instead of failing like link(2).
    name: "AtMostOneHolder",
    before: "IF lock = None\n     THEN /\\ lock' = token[p]",
    after: "IF lock # Unreadable\n     THEN /\\ lock' = token[p]",
  },
  {
    name: "AtMostOneHolder",
    before: "IF succ[key] = None",
    after: "IF TRUE",
  },
  {
    // A walker that probes only the root succeeds a live reclaimer.
    name: "LiveHolderKept",
    before: "IF Running(seen[p])",
    after: "IF Running(seen[p]) /\\ chain[p] = <<>>",
  },
  { name: "LiveHolderKept", ...unverifiedEvict },
  { name: "EvictOnlyRoot", ...unverifiedEvict },
] as const satisfies ReadonlyArray<Mutation>;

// Keying a walk's succession by the holder token lets two chains share one
// succession file; a tidy of one then reopens the other to a second winner.
const sharedAttemptToken: Mutation = {
  name: "AtMostOneHolder",
  before:
    "THEN /\\ attempt' = [attempt EXCEPT ![p] = next]\n                  /\\ Mint(p)",
  after:
    "THEN /\\ attempt' = [attempt EXCEPT ![p] = token[p]]\n                  /\\ UNCHANGED <<owner, next>>",
};

const isPaused = (sim: LockSimulation, proc: LockProc): boolean =>
  LOCK_STEPS.some((step) => step === sim.pcOf(proc));
const holders = (sim: LockSimulation): ReadonlyArray<LockProc> =>
  lockProcs.filter((proc) => sim.pcOf(proc) === "held");

// Steps every paused process in turn until none is mid-protocol.
async function drive(
  sim: LockSimulation,
  procs: ReadonlyArray<LockProc> = lockProcs,
): Promise<void> {
  for (let turn = 0; turn < 100; turn++) {
    const paused = procs.filter((proc) => isPaused(sim, proc));
    if (paused.length === 0) return;
    for (const proc of paused) await sim.advance(proc);
  }
  throw new AppError("internal", "The lock protocol did not settle");
}

// Leaves the lock naming p's dead pid, with p restarted under a new one.
async function strandLock(sim: LockSimulation): Promise<void> {
  await sim.advance("p");
  await drive(sim, ["p"]);
  expect(sim.pcOf("p")).toBe("held");
  await sim.crash("p");
  await sim.crash("p");
}

describeModelChecks({
  model,
  distinct: 119_540,
  actionMaps: [
    hostActions,
    apiActions,
    lockActions,
    processActions,
    stepActions,
  ],
  mutations,
  boundedMutations: [
    {
      title:
        "finds two chains sharing a succession file once a second restart is in bounds",
      mutation: sharedAttemptToken,
      passes: {},
      fails: { MaxRestarts: 2 },
    },
  ],
});

describe("DataDirLock trace conformance", () => {
  it("refuses a second holder and hands the lock over on release", async () => {
    const sim = await simulateLock();
    await sim.advance("p");
    await drive(sim);
    await sim.advance("q");
    await drive(sim);
    expect([sim.pcOf("p"), sim.pcOf("q")]).toEqual(["held", "refused"]);
    await sim.advance("p");
    await drive(sim);
    await sim.advance("q");
    await drive(sim);
    expect([sim.pcOf("p"), sim.pcOf("q")]).toEqual(["idle", "held"]);
    await sim.advance("q");
    await drive(sim);
    const run = await sim.finish();
    expect(run.refusals).toEqual([{ reason: "held", pid: 40_000 }]);
    expect(run.litter).toEqual([]);
    expectConforms(run);
  });

  it("reclaims a crashed holder's lock and tidies the succession file", async () => {
    const sim = await simulateLock();
    await strandLock(sim);
    await sim.advance("q");
    await drive(sim);
    expect(holders(sim)).toEqual(["q"]);
    const run = await sim.finish();
    expect(run.trace.map(({ action }) => action)).toEqual([
      undefined,
      "Begin",
      "Publish",
      "Crash",
      "Restart",
      "Begin",
      "Publish",
      "Inspect",
      "Probe",
      "Succeed",
      "Verify",
      "Evict",
      "Tidy",
      "Publish",
    ]);
    expect(run.litter).toEqual([]);
    expectConforms(run);
  });

  it("lets exactly one of two racing reclaimers win and refuses the other", async () => {
    const sim = await simulateLock();
    await strandLock(sim);
    await sim.advance("p");
    await sim.advance("q");
    await drive(sim);
    expect(holders(sim)).toEqual(["p"]);
    const run = await sim.finish();
    expect(run.refusals).toEqual([{ reason: "reclaiming", pid: 40_001 }]);
    expect(run.litter).toEqual([]);
    expectConforms(run);
  });

  it("lets a late reclaimer re-read the lock and leave the new holder alone", async () => {
    const sim = await simulateLock();
    await strandLock(sim);
    await sim.advance("q");
    while (sim.pcOf("q") !== "succeed") await sim.advance("q");
    await sim.advance("p");
    await drive(sim, ["p"]);
    expect(holders(sim)).toEqual(["p"]);
    // q now wins the succession file p already tidied away.
    await sim.advance("q");
    expect(sim.pcOf("q")).toBe("verify");
    await drive(sim, ["q"]);
    expect([sim.pcOf("p"), sim.pcOf("q")]).toEqual(["held", "refused"]);
    const run = await sim.finish();
    expect(run.refusals).toEqual([{ reason: "held", pid: 40_001 }]);
    expect(run.litter).toEqual([]);
    expectConforms(run);
  });

  it("never reclaims a lock whose holder cannot be read", async () => {
    const sim = await simulateLock({ unreadableLock: true });
    for (const proc of lockProcs) {
      await sim.advance(proc);
      await drive(sim);
    }
    const run = await sim.finish();
    expect(run.refusals.map(({ reason }) => reason)).toEqual([
      "unreadable",
      "unreadable",
    ]);
    expectConforms(run);
  });

  it.each(LOCK_STEPS)(
    "recovers when a process crashes before %s",
    async (step: LockStep) => {
      const sim = await simulateLock();
      await strandLock(sim);
      await sim.advance("p");
      await sim.advance("q");
      let crashed: LockProc | undefined;
      for (let turn = 0; turn < 50 && crashed === undefined; turn++) {
        for (const proc of lockProcs) {
          if (sim.pcOf(proc) === step) {
            crashed = proc;
            await sim.crash(proc);
            break;
          }
          if (isPaused(sim, proc) || sim.pcOf(proc) === "held")
            await sim.advance(proc);
        }
      }
      const victim = requireDefined(crashed, `No process reached ${step}`);
      await drive(sim);
      await sim.crash(victim);
      for (const proc of lockProcs)
        if (holders(sim).length === 0) {
          await sim.advance(proc);
          await drive(sim);
        }
      expect(holders(sim)).toHaveLength(1);
      await sim.advance(requireDefined(holders(sim)[0], "No holder"));
      await drive(sim);
      const run = await sim.finish();
      // Only a crash between eviction and tidying strands a succession file.
      expect(run.litter).toHaveLength(step === "tidy" ? 1 : 0);
      expectConforms(run);
    },
  );

  it("matches random interleavings of two contenders with crashes", async () => {
    const command = fc.record({
      proc: fc.constantFrom(...lockProcs),
      crash: fc.oneof(
        { weight: 5, arbitrary: fc.constant(false) },
        { weight: 1, arbitrary: fc.constant(true) },
      ),
    });
    await fc.assert(
      fc.asyncProperty(
        fc.boolean(),
        fc.array(command, { minLength: 1, maxLength: 40 }),
        async (stranded, commands) => {
          const sim = await simulateLock();
          if (stranded) await strandLock(sim);
          for (const { proc, crash } of commands) {
            await (crash ? sim.crash(proc) : sim.advance(proc));
            expect(holders(sim).length).toBeLessThanOrEqual(1);
          }
          expectConforms(await sim.finish());
        },
      ),
      { numRuns: propertyRuns({ ci: 60, local: 100 }) },
    );
  });

  it("rejects a trace in which a second reclaimer also wins the succession", async () => {
    const sim = await simulateLock();
    await strandLock(sim);
    await sim.advance("p");
    await sim.advance("q");
    await drive(sim);
    const run = await sim.finish();
    expectConforms(run);
    const lost = run.trace.findIndex(
      ({ action, params }) =>
        action === "Succeed" && Array.isArray(params) && params[0] === "q",
    );
    expect(run.trace[lost]?.state).toMatchObject({ pc: { q: "follow" } });
    const forged = run.trace.map((entry, index) =>
      index === lost ?
        { ...entry, state: { ...entry.state, pc: { q: "verify", "...": 0 } } }
      : entry,
    );
    expect(model.match(forged, run.constants)).toMatchObject({
      status: "mismatch",
      matched: lost,
    });
  });
});
