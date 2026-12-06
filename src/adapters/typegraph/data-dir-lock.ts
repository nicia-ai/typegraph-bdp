import { randomUUID } from "node:crypto";
import { link, open, readFile, rm } from "node:fs/promises";

import { z } from "zod";

import { AppError } from "../../errors.ts";
import { parseJsonWith } from "../../parsing.ts";
import { err, ok, type Result } from "../../result.ts";

// A single-instance lock on a data directory, modeled by specs/DataDirLock.tla.
//
// The lock file `<dataDir>.lock` names its holder's pid and a token minted for
// each acquisition, so a reused pid never passes for the holder. Every file is
// published whole: written and synced under a unique temporary name, then
// linked into place, which fails if the name exists. A reader therefore never
// sees a half-written holder, and one it cannot parse counts as held.
//
// A lock whose pid is dead is reclaimed through succession files
// `<dataDir>.lock.reclaim-<key>`. Each is linked once and names the walker that
// won the right to act for <key>: first the dead holder's token, then, if that
// walker dies too, its own attempt token. The single winner at the end of the
// chain re-reads the lock and removes it only if it still names the dead root,
// then removes the chain and races to publish like anyone else. Attempt tokens
// are minted per walk, never shared with a holder token, so two chains never
// contend for one succession file. A crash between eviction and tidying leaves
// succession files that only name holders that can never return.

export const LOCK_STEPS = [
  "publish",
  "inspect",
  "probe",
  "succeed",
  "follow",
  "verify",
  "evict",
  "tidy",
  "confirm",
  "remove",
] as const;
export type LockStep = (typeof LOCK_STEPS)[number];

// The files and processes the protocol observes. Tests substitute pids and
// interleave steps; `publish` must create the file whole or not at all.
export type LockHost = Readonly<{
  pid: number;
  isRunning: (pid: number) => boolean;
  mintToken: () => string;
  // Creates `path` holding `content`, or returns false if `path` exists.
  publish: (path: string, content: string) => Promise<boolean>;
  // The file's text, or undefined if it does not exist.
  read: (path: string) => Promise<string | undefined>;
  // Removes `path` if it exists.
  remove: (path: string) => Promise<void>;
}>;

export type DataDirLockRefusal = Readonly<
  | { reason: "held"; pid: number }
  | { reason: "reclaiming"; pid: number }
  | { reason: "unreadable"; path: string }
  | { reason: "contended" }
>;

export type DataDirLock = Readonly<{
  // Removes the lock if it still names this acquisition. Repeated calls share one release.
  release: () => Promise<void>;
}>;

export type DataDirLockOptions = Readonly<{
  dataDir: string;
  host?: LockHost;
  // Runs before each step; the step names its DataDirLock.tla action.
  beforeStep?: (step: LockStep) => Promise<void>;
}>;

// Rounds restart after the lock vanishes or a reclaim finishes; another
// process taking it on every round is reported as contention.
const MAX_ROUNDS = 3;

const tokenSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u);
const holderSchema = z
  .strictObject({ pid: z.number().int().positive(), token: tokenSchema })
  .readonly();
type Holder = z.infer<typeof holderSchema>;

type Reading =
  | Readonly<{ kind: "missing" }>
  | Readonly<{ kind: "unreadable" }>
  | Readonly<{ kind: "holder"; holder: Holder }>;

// `contested` is the key whose succession file the walker races for next;
// `passed` are the dead keys before it, starting at the root holder's token.
type Walk = Readonly<{
  root: string;
  attempt: string;
  passed: ReadonlyArray<string>;
  contested: string;
}>;
type Keys = readonly [string, ...string[]];

type Phase =
  | Readonly<{ step: "publish"; round: number }>
  | Readonly<{ step: "inspect"; round: number }>
  | Readonly<{
      step: "probe";
      round: number;
      seen: Holder;
      walk: Walk | undefined;
    }>
  | Readonly<{
      step: "succeed" | "follow" | "verify" | "evict";
      round: number;
      walk: Walk;
    }>
  | Readonly<{ step: "tidy"; round: number; keys: Keys }>;

type Outcome =
  | Phase
  | Readonly<{ step: "held" }>
  | Readonly<{ step: "refused"; refusal: DataDirLockRefusal }>;

type Protocol = Readonly<{
  host: LockHost;
  dataDir: string;
  lockPath: string;
  token: string;
}>;

function errorCode(cause: unknown): unknown {
  return cause instanceof Error && "code" in cause ? cause.code : undefined;
}

export const nodeLockHost: LockHost = {
  pid: process.pid,
  isRunning(pid) {
    try {
      process.kill(pid, 0);
      return true;
    } catch (cause) {
      if (errorCode(cause) === "EPERM") return true;
      if (errorCode(cause) === "ESRCH") return false;
      throw new AppError("internal", `Unable to probe process ${pid}`, {
        cause,
      });
    }
  },
  mintToken: randomUUID,
  async publish(path, content) {
    const staging = `${path}.${randomUUID()}.tmp`;
    const handle = await open(staging, "wx");
    try {
      await handle.writeFile(content);
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await link(staging, path);
      return true;
    } catch (cause) {
      if (errorCode(cause) === "EEXIST") return false;
      throw cause;
    } finally {
      await rm(staging, { force: true });
    }
  },
  async read(path) {
    try {
      return await readFile(path, "utf8");
    } catch (cause) {
      if (errorCode(cause) === "ENOENT") return undefined;
      throw cause;
    }
  },
  async remove(path) {
    await rm(path, { force: true });
  },
};

export function lockPathOf(dataDir: string): string {
  return `${dataDir}.lock`;
}

export function successionPathOf(dataDir: string, key: string): string {
  return `${lockPathOf(dataDir)}.reclaim-${key}`;
}

function holderText(host: LockHost, token: string): string {
  return JSON.stringify({ pid: host.pid, token });
}

async function readHolder(host: LockHost, path: string): Promise<Reading> {
  const text = await host.read(path);
  if (text === undefined) return { kind: "missing" };
  const parsed = parseJsonWith(text, holderSchema);
  return parsed.ok ?
      { kind: "holder", holder: parsed.value }
    : { kind: "unreadable" };
}

function refuse(refusal: DataDirLockRefusal): Outcome {
  return { step: "refused", refusal };
}

function again(round: number): Outcome {
  return round < MAX_ROUNDS ?
      { step: "publish", round: round + 1 }
    : refuse({ reason: "contended" });
}

function walkPast(
  phase: Readonly<{ seen: Holder; walk: Walk | undefined }>,
  host: LockHost,
): Walk {
  const { seen, walk } = phase;
  if (walk === undefined)
    return {
      root: seen.token,
      attempt: host.mintToken(),
      passed: [],
      contested: seen.token,
    };
  return {
    ...walk,
    passed: [...walk.passed, walk.contested],
    contested: seen.token,
  };
}

function walkedKeys(walk: Walk): Keys {
  const [first, ...rest] = walk.passed;
  return first === undefined ?
      [walk.contested]
    : [first, ...rest, walk.contested];
}

// Performs the step a phase names and returns the phase it leads to.
async function advance(protocol: Protocol, phase: Phase): Promise<Outcome> {
  const { host, lockPath, token } = protocol;
  const { round } = phase;
  switch (phase.step) {
    case "publish":
      return (await host.publish(lockPath, holderText(host, token))) ?
          { step: "held" }
        : { step: "inspect", round };
    case "inspect": {
      const reading = await readHolder(host, lockPath);
      if (reading.kind === "missing") return again(round);
      if (reading.kind === "unreadable")
        return refuse({ reason: "unreadable", path: lockPath });
      return { step: "probe", round, seen: reading.holder, walk: undefined };
    }
    case "probe": {
      const { pid } = phase.seen;
      if (host.isRunning(pid))
        return refuse({
          reason: phase.walk === undefined ? "held" : "reclaiming",
          pid,
        });
      return { step: "succeed", round, walk: walkPast(phase, host) };
    }
    case "succeed": {
      const { walk } = phase;
      const won = await host.publish(
        successionPathOf(protocol.dataDir, walk.contested),
        holderText(host, walk.attempt),
      );
      return { step: won ? "verify" : "follow", round, walk };
    }
    case "follow": {
      const { walk } = phase;
      const path = successionPathOf(protocol.dataDir, walk.contested);
      const reading = await readHolder(host, path);
      if (reading.kind === "missing") return again(round);
      if (reading.kind === "unreadable")
        return refuse({ reason: "unreadable", path });
      return { step: "probe", round, seen: reading.holder, walk };
    }
    case "verify": {
      const { walk } = phase;
      const reading = await readHolder(host, lockPath);
      const rooted =
        reading.kind === "holder" && reading.holder.token === walk.root;
      return rooted ?
          { step: "evict", round, walk }
        : { step: "tidy", round, keys: walkedKeys(walk) };
    }
    case "evict":
      await host.remove(lockPath);
      return { step: "tidy", round, keys: walkedKeys(phase.walk) };
    case "tidy": {
      const [key, next, ...rest] = phase.keys;
      await host.remove(successionPathOf(protocol.dataDir, key));
      return next === undefined ?
          again(round)
        : { step: "tidy", round, keys: [next, ...rest] };
    }
  }
}

function heldLock(
  protocol: Protocol,
  beforeStep: (step: LockStep) => Promise<void>,
): DataDirLock {
  const { host, lockPath, token } = protocol;
  async function release(): Promise<void> {
    await beforeStep("confirm");
    const reading = await readHolder(host, lockPath);
    if (reading.kind !== "holder" || reading.holder.token !== token) return;
    await beforeStep("remove");
    await host.remove(lockPath);
  }
  let released: Promise<void> | undefined;
  return { release: () => (released ??= release()) };
}

function proceed(): Promise<void> {
  return Promise.resolve();
}

export async function acquireDataDirLock(
  options: DataDirLockOptions,
): Promise<Result<DataDirLock, DataDirLockRefusal>> {
  const { dataDir, host = nodeLockHost, beforeStep = proceed } = options;
  const protocol: Protocol = {
    host,
    dataDir,
    lockPath: lockPathOf(dataDir),
    token: host.mintToken(),
  };
  let phase: Phase = { step: "publish", round: 1 };
  for (;;) {
    await beforeStep(phase.step);
    const outcome = await advance(protocol, phase);
    if (outcome.step === "held") return ok(heldLock(protocol, beforeStep));
    if (outcome.step === "refused") return err(outcome.refusal);
    phase = outcome;
  }
}
