import type { Observation } from "everystate";
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { openNiciaStore } from "../../src/adapters/nicia.ts";
import type { ReplyLog } from "../../src/adapters/nicia/replies.ts";
import { openSqliteReplies } from "../../src/adapters/nicia/sqlite-replies.ts";
import { replySchema } from "../../src/contracts/calls.ts";
import { AppError } from "../../src/errors.ts";
import { bodyOf, jsonRequest, serve } from "./http-fixture.ts";
import { fakeBrain } from "./nicia-brain.ts";
import { options } from "./nicia-fixture.ts";
import { scaledRuns } from "./property-budget.ts";
import { withScratchLocation } from "./storage-engines.ts";
import {
  type ActionsOf,
  conforms,
  describeModelChecks,
  type Mutation,
  tlaModel,
} from "./tla-model.ts";

const model = tlaModel("ReplyClaim");

const logActions = {
  read: ["Read"],
  claim: ["Claim"],
  settle: ["Settle"],
  release: ["Release"],
} as const satisfies ActionsOf<keyof ReplyLog>;
const callerActions = {
  write: "Write",
  cutOff: "CutOff",
  reply: "Observe",
} as const;

const mutations = [
  {
    name: "AtMostOneWrite",
    before: 'IF log = "free"\n',
    after: "IF TRUE\n",
  },
  {
    name: "FreeMeansUnwritten",
    before: '/\\ log\' = "free"\n  /\\ Mark(caller, "done", "failed")',
    after: '/\\ log\' = "free"\n  /\\ Mark(caller, "owner", "")',
    alongside: [
      {
        before: 'Release(caller) ==\n  /\\ clients[caller].phase = "owner"',
        after: 'Release(caller) ==\n  /\\ clients[caller].phase = "wrote"',
      },
    ],
  },
  {
    name: "OkMeansWritten",
    before: '[] log = "claimed" -> Mark(caller, "done", "in-doubt")',
    after: '[] log = "claimed" -> Mark(caller, "done", "ok")',
  },
  {
    name: "SettledIsFinal",
    before:
      '[] OTHER -> Mark(caller, "done", "ok")\n  /\\ UNCHANGED <<log, writes>>',
    after:
      '[] OTHER -> Mark(caller, "done", "ok")\n  /\\ log\' = "free" /\\ UNCHANGED writes',
  },
] as const satisfies ReadonlyArray<Mutation>;

describeModelChecks({
  model,
  distinct: 62,
  actionMaps: [logActions, callerActions],
  mutations,
});

const callers = ["a", "b"] as const;
type Caller = (typeof callers)[number];
// What befalls a caller's Call: nothing, a failure before its write, a write
// whose answer is lost, or a gateway that dies before it settles.
const fates = ["none", "before-write", "lost-answer", "dies"] as const;
type Fate = (typeof fates)[number];
type Turn = Readonly<{ caller: Caller; fate: Fate }>;

const key = "one-key";
const died = new AppError("internal", "The gateway died");
const statusOf = async (log: ReplyLog) => {
  const known = await log.read(key);
  if (known === undefined) return "free";
  return known.reply === undefined ? "claimed" : "settled";
};

// Runs rounds of Calls through two gateways that share a reply log file, each
// round's Calls at once, and records every step in the order it took effect.
async function traceClaims(
  rounds: ReadonlyArray<ReadonlyArray<Turn>>,
): Promise<Observation[]> {
  return withScratchLocation(async (path) => {
    const opened = await Promise.all(
      callers.map(() => openSqliteReplies({ path, brainId: options.brainId })),
    );
    try {
      const trace: Observation[] = [];
      const steps: Readonly<{ action: string; caller: Caller }>[] = [];
      const fate: Record<Caller, Fate> = { a: "none", b: "none" };
      const written = { count: 0 };
      let turn: Promise<unknown> = Promise.resolve();
      // One step at a time, so the order recorded is the order it happened in.
      const step = <T>(
        input: Readonly<{ action: string; caller: Caller; log: ReplyLog }>,
        run: () => Promise<T>,
      ): Promise<T> => {
        const { action, caller, log } = input;
        const taken = turn.then(async () => {
          const result = await run();
          steps.push({ action, caller });
          trace.push({
            action,
            params: [caller],
            state: { log: await statusOf(log) },
          });
          return result;
        });
        turn = taken.catch(() => undefined);
        return taken;
      };
      const observed = (caller: Caller, log: ReplyLog): ReplyLog => ({
        read: (name) =>
          step({ action: "Read", caller, log }, () => log.read(name)),
        claim: (binding) =>
          step({ action: "Claim", caller, log }, () => log.claim(binding)),
        settle: (name, reply) =>
          fate[caller] === "dies" ?
            Promise.reject(died)
          : step({ action: "Settle", caller, log }, () =>
              log.settle(name, reply),
            ),
        release: (name) =>
          step({ action: "Release", caller, log }, () => log.release(name)),
      });
      const landed = (caller: Caller): void => {
        written.count += 1;
        steps.push({ action: "Write", caller });
        trace.push({
          action: "Write",
          params: [caller],
          state: { writes: written.count },
        });
      };
      const gateways = await Promise.all(
        callers.map(async (caller, index) => {
          const log = opened[index];
          if (log === undefined) throw died;
          // Every write lands, so a second one would show: each caller has a
          // Brain of its own to write to, and the count is shared.
          const brain = fakeBrain({
            before: ({ method, path: at }) =>
              (
                fate[caller] === "before-write" &&
                method === "GET" &&
                at.startsWith("/records/")
              ) ?
                new Response("", { status: 503 })
              : undefined,
            applied: () => {
              landed(caller);
              if (fate[caller] === "lost-answer")
                throw new TypeError("connection reset");
            },
          });
          const store = await openNiciaStore({
            ...options,
            fetch: brain.fetch,
            replies: observed(caller, log),
          });
          const { send } = serve({ store, reportFault: () => undefined });
          return { caller, send };
        }),
      );
      const create = {
        type: "Record",
        authority: "urn:nicia:brain:1.0.0",
        body: { label: "Acme" },
        requestedId: { kind: "exact", value: "acme" },
      };
      const responses: Record<Caller, string> = { a: "", b: "" };
      for (const round of rounds) {
        await Promise.all(
          round.map(async (next) => {
            const gateway = gateways.find(
              ({ caller }) => caller === next.caller,
            );
            if (gateway === undefined) throw died;
            fate[next.caller] = next.fate;
            const reply = await gateway.send(
              "sys/packages/core/create/-/call",
              jsonRequest({ arguments: create, idempotencyKey: key }),
            );
            responses[next.caller] = await codeOf(reply);
            const last = steps.findLast(({ caller }) => caller === next.caller);
            if (last?.action === "Write")
              trace.push({ action: "CutOff", params: [next.caller] });
          }),
        );
        trace.push({
          action: "Observe",
          state: {
            writes: written.count,
            clients: Object.fromEntries(
              callers.map((caller) => [
                caller,
                {
                  phase: responses[caller] === "" ? "idle" : "done",
                  response: responses[caller],
                },
              ]),
            ),
          },
        });
      }
      return trace;
    } finally {
      await Promise.all(opened.map(({ close }) => close()));
    }
  });
}

async function codeOf(reply: Response): Promise<string> {
  if (reply.status === 503) return "in-doubt";
  if (reply.status !== 200) return "failed";
  const { outcome } = await bodyOf(reply, replySchema);
  return outcome.kind === "success" ? "ok" : "failed";
}

describe("ReplyClaim conformance", () => {
  it.each(fates)(
    "matches two gateways racing one key, then asking again, when one meets %s",
    async (fate) => {
      const trace = await traceClaims([
        [
          { caller: "a", fate },
          { caller: "b", fate },
        ],
        [{ caller: "a", fate: "none" }],
        [{ caller: "b", fate: "none" }],
      ]);
      expect(trace.map(({ action }) => action)).toContain("Claim");
      expect(model.match(trace)).toEqual(conforms(trace));
    },
  );

  it("rejects a trace that writes again after a lost answer", async () => {
    const trace = await traceClaims([
      [{ caller: "a", fate: "lost-answer" }],
      [{ caller: "a", fate: "none" }],
    ]);
    const forged = trace.map((entry, index) =>
      index === trace.length - 1 ?
        { ...entry, state: { ...entry.state, writes: 2 } }
      : entry,
    );
    expect(model.match(forged)).toMatchObject({
      status: "mismatch",
      matched: trace.length - 1,
    });
  });

  it("matches generated rounds of Calls and failures", async () => {
    const turn = (caller: Caller) =>
      fc.record({
        caller: fc.constant(caller),
        fate: fc.constantFrom(...fates),
      });
    const round = fc.oneof(
      turn("a").map((only) => [only]),
      turn("b").map((only) => [only]),
      fc.tuple(turn("a"), turn("b")),
    );
    await fc.assert(
      fc.asyncProperty(
        fc.array(round, { minLength: 1, maxLength: 4 }),
        async (rounds) => {
          const trace = await traceClaims(rounds);
          expect(model.match(trace)).toEqual(conforms(trace));
        },
      ),
      { numRuns: scaledRuns({ ci: 20, local: 40 }, 1) },
    );
  });
});
