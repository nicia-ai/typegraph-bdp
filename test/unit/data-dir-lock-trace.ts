import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import type { Observation } from "everystate";
import { expect } from "vitest";
import { z } from "zod";

import {
  acquireDataDirLock,
  type DataDirLock,
  type DataDirLockRefusal,
  LOCK_STEPS,
  type LockHost,
  lockPathOf,
  type LockStep,
  nodeLockHost,
} from "../../src/adapters/typegraph/data-dir-lock.ts";
import { parseJsonWith } from "../../src/parsing.ts";
import { requireDefined } from "../../src/result.ts";
import { type Constants, type Handoff, handoff } from "./tla-model.ts";

// Drives the real lock over a real directory. Each simulated process has its
// own pid in a fake process table and pauses before every protocol step, so a
// schedule decides the interleaving and a crash stops a process between steps
// with its files left behind, as specs/DataDirLock.tla allows.

export const lockProcs = ["p", "q"] as const;
export type LockProc = (typeof lockProcs)[number];

export const stepActions = {
  publish: "Publish",
  inspect: "Inspect",
  probe: "Probe",
  succeed: "Succeed",
  follow: "Follow",
  verify: "Verify",
  evict: "Evict",
  tidy: "Tidy",
  confirm: "Confirm",
  remove: "Remove",
} as const satisfies Readonly<Record<LockStep, string>>;

type Settled = "idle" | "held" | "refused" | "crashed";
type Pc = LockStep | Settled;

class SimulatedCrash extends Error {
  constructor(proc: LockProc) {
    super(`Process ${proc} crashed`);
    this.name = "SimulatedCrash";
  }
}

type Sim = {
  name: LockProc;
  incarnation: number;
  pc: Pc;
  token: number;
  gate: PromiseWithResolvers<"go" | "crash"> | undefined;
  turn: Handoff;
  lock: DataDirLock | undefined;
};

type Snapshot = Readonly<{
  action: string | undefined;
  proc: LockProc | undefined;
  pc: Readonly<Record<LockProc, Pc>>;
  inc: Readonly<Record<LockProc, number>>;
  token: Readonly<Record<LockProc, number>>;
  next: number;
  lock: string | undefined;
  succession: ReadonlyMap<string, string>;
}>;

export type LockTrace = Readonly<{
  trace: Observation[];
  // The bounds the trace needs: tokens minted and restarts taken.
  constants: Constants;
  refusals: ReadonlyArray<DataDirLockRefusal>;
  // Succession files present when the run ended.
  litter: ReadonlyArray<string>;
}>;

export type LockSimulation = Readonly<{
  // Begins acquiring when idle or refused, takes the next step when paused,
  // starts releasing when held, and restarts when crashed.
  advance: (proc: LockProc) => Promise<void>;
  // Crashes a running process, or restarts a crashed one.
  crash: (proc: LockProc) => Promise<void>;
  pcOf: (proc: LockProc) => Pc;
  finish: () => Promise<LockTrace>;
}>;

const holderSchema = z
  .strictObject({ pid: z.number(), token: z.string() })
  .readonly();
const PID_BASE = 40_000;
const isStep = (pc: Pc): pc is LockStep =>
  LOCK_STEPS.some((step) => step === pc);

function tokenNumber(token: string): number {
  const match = /^t(\d+)$/u.exec(token);
  return Number(requireDefined(match?.[1], `Foreign token ${token}`));
}

function idleSim(name: LockProc): Sim {
  return {
    name,
    incarnation: 0,
    pc: "idle",
    token: 0,
    gate: undefined,
    turn: handoff(`Process ${name}`),
    lock: undefined,
  };
}

function pidOf(proc: Sim): number {
  return PID_BASE + lockProcs.indexOf(proc.name) * 1_000 + proc.incarnation;
}

export async function simulateLock(
  options: Readonly<{ unreadableLock?: boolean }> = {},
): Promise<LockSimulation> {
  const directory = await mkdtemp(join(tmpdir(), "bdp-data-dir-lock-"));
  const dataDir = join(directory, "scope");
  const lockPath = lockPathOf(dataDir);
  const successionPrefix = `${basename(lockPath)}.reclaim-`;
  if (options.unreadableLock === true) await writeFile(lockPath, "");

  const live = new Set<number>();
  const refusals: DataDirLockRefusal[] = [];
  const snapshots: Snapshot[] = [];
  let minted = 0;
  const sims: Record<LockProc, Sim> = { p: idleSim("p"), q: idleSim("q") };
  for (const sim of Object.values(sims)) live.add(pidOf(sim));

  async function snapshot(
    action: string | undefined,
    proc: LockProc | undefined,
  ): Promise<void> {
    const names = await readdir(dirname(lockPath));
    expect(
      names.filter((name) => name.endsWith(".tmp")),
      "publish left a staging file",
    ).toEqual([]);
    const succession = new Map<string, string>();
    for (const name of names.filter((entry) =>
      entry.startsWith(successionPrefix),
    )) {
      const text = await nodeLockHost.read(join(directory, name));
      succession.set(
        name.slice(successionPrefix.length),
        requireDefined(text, name),
      );
    }
    snapshots.push({
      action,
      proc,
      pc: { p: sims.p.pc, q: sims.q.pc },
      inc: { p: sims.p.incarnation, q: sims.q.incarnation },
      token: { p: sims.p.token, q: sims.q.token },
      next: minted + 1,
      lock: await nodeLockHost.read(lockPath),
      succession,
    });
  }

  function hostFor(sim: Sim): LockHost {
    const pid = pidOf(sim);
    return {
      ...nodeLockHost,
      pid,
      isRunning: (probed) => live.has(probed),
      mintToken: () => `t${String(++minted)}`,
    };
  }

  function settle(sim: Sim, pc: Settled): void {
    sim.pc = pc;
    if (pc !== "held") sim.token = 0;
    sim.turn.arrive();
  }

  function fail(sim: Sim, cause: unknown): void {
    if (cause instanceof SimulatedCrash) settle(sim, "crashed");
    else sim.turn.fail(cause);
  }

  async function pause(sim: Sim, step: LockStep): Promise<void> {
    sim.pc = step;
    sim.gate = Promise.withResolvers();
    sim.turn.arrive();
    const verdict = await sim.gate.promise;
    sim.gate = undefined;
    if (verdict === "crash") throw new SimulatedCrash(sim.name);
  }

  async function begin(sim: Sim): Promise<void> {
    await sim.turn.run(() => {
      void acquireDataDirLock({
        dataDir,
        host: hostFor(sim),
        beforeStep: (step) => pause(sim, step),
      }).then(
        (result) => {
          if (result.ok) {
            sim.lock = result.value;
            settle(sim, "held");
          } else {
            refusals.push(result.error);
            settle(sim, "refused");
          }
        },
        (cause: unknown) => {
          fail(sim, cause);
        },
      );
    });
  }

  async function advance(proc: LockProc): Promise<void> {
    const sim = sims[proc];
    const { pc, gate, lock } = sim;
    if (pc === "idle" || pc === "refused") {
      const token = minted + 1;
      await begin(sim);
      sim.token = token;
      return snapshot("Begin", proc);
    }
    if (pc === "held") {
      const held = requireDefined(lock, "Held without a lock");
      await sim.turn.run(() => {
        void held.release().then(
          () => {
            sim.lock = undefined;
            settle(sim, "idle");
          },
          (cause: unknown) => {
            fail(sim, cause);
          },
        );
      });
      return snapshot("Close", proc);
    }
    if (pc === "crashed") return crash(proc);
    const open = requireDefined(gate, `Process ${proc} is not paused`);
    await sim.turn.run(() => {
      open.resolve("go");
    });
    return snapshot(stepActions[pc], proc);
  }

  async function crash(proc: LockProc): Promise<void> {
    const sim = sims[proc];
    if (sim.pc === "crashed") {
      sim.incarnation += 1;
      live.add(pidOf(sim));
      sim.pc = "idle";
      return snapshot("Restart", proc);
    }
    live.delete(pidOf(sim));
    const { gate } = sim;
    if (gate === undefined) settle(sim, "crashed");
    else
      await sim.turn.run(() => {
        gate.resolve("crash");
      });
    sim.lock = undefined;
    return snapshot("Crash", proc);
  }

  async function finish(): Promise<LockTrace> {
    // A paused process would otherwise hold its acquisition open forever.
    for (const sim of Object.values(sims))
      if (isStep(sim.pc)) await crash(sim.name);
    await rm(directory, { recursive: true, force: true });
    const tokens = Math.max(minted, 1);
    const restarts = Math.max(1, sims.p.incarnation, sims.q.incarnation);
    const unreadable = tokens + 1;
    const lockValue = (text: string | undefined): number => {
      if (text === undefined) return 0;
      const parsed = parseJsonWith(text, holderSchema);
      return parsed.ok ? tokenNumber(parsed.value.token) : unreadable;
    };
    const trace = snapshots.map((entry): Observation => {
      const succ = Array.from({ length: tokens }, (_, index) => {
        const text = entry.succession.get(`t${String(index + 1)}`);
        return text === undefined ? 0 : lockValue(text);
      });
      const state = {
        pc: entry.pc,
        inc: entry.inc,
        token: entry.token,
        next: entry.next,
        lock: lockValue(entry.lock),
        succ,
      };
      return entry.action === undefined ?
          { state }
        : { action: entry.action, params: [entry.proc], state };
    });
    const last = requireDefined(snapshots.at(-1), "Empty trace");
    return {
      trace,
      constants: { MaxTokens: tokens, MaxRestarts: restarts },
      refusals,
      litter: [...last.succession.keys()],
    };
  }

  await snapshot(undefined, undefined);
  return { advance, crash, pcOf: (proc) => sims[proc].pc, finish };
}
