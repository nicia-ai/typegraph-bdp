import type { Observation } from "everystate";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import type { TypeGraphStore } from "../../src/adapters/typegraph.ts";
import { TRANSFER_LIFETIME_SECONDS } from "../../src/adapters/typegraph/import-segments.ts";
import { PROTOCOL_VERSION } from "../../src/contracts.ts";
import {
  idempotencyKeySchema,
  problemSchema,
} from "../../src/contracts/calls.ts";
import { AppError } from "../../src/errors.ts";
import type { BdpStore } from "../../src/store.ts";
import { bodyOf, JSONL_TYPE, serve } from "./http-fixture.ts";
import { scaledRuns } from "./property-budget.ts";
import {
  everyResource,
  type StorageEngine,
  storageEngines,
  withScratchLocation,
} from "./storage-engines.ts";
import {
  type ActionsOf,
  conforms,
  describeModelChecks,
  type Mutation,
  tlaModel,
} from "./tla-model.ts";

const MAX_STEP = 4;
const model = tlaModel("ImportTransfer", { MaxStep: MAX_STEP });

const storeActions = {
  importSegment: ["Send"],
} as const satisfies ActionsOf<keyof Pick<BdpStore, "importSegment">>;
const surroundings = { clock: "Expire", process: "Restart" } as const;

const mutations = [
  {
    name: "PublishedWhole",
    before: "published' = IF last THEN staged ELSE published",
    after: "published' = IF last THEN staged ELSE Append(published, part)",
  },
  {
    name: "PublishedWhole",
    before: "staged' = IF last THEN <<>> ELSE Append(staged, part)",
    after: "staged' = IF last THEN <<>> ELSE <<part>>",
  },
  {
    name: "KeptForNext",
    before: 'staged\' = IF steps[last].phase = "issued" THEN <<>> ELSE staged',
    after: "staged' = <<>>",
  },
  {
    name: "OneNext",
    before: "IF place = at + 1 /\\ ~last THEN",
    after: "IF place > at /\\ ~last THEN",
  },
  {
    name: "AnswersAreFinal",
    before: '[] step.phase = "expired" -> Answer(Reply("cursor-expired", 0))',
    after: '[] step.phase = "expired" -> Accept(at, part, by)',
  },
  {
    name: "Retry",
    before: "/\\ step.part = part /\\ by = bound",
    after: "/\\ step.part = part",
  },
  {
    name: "Retry",
    before: "/\\ step.part = part /\\ by = bound",
    after: "/\\ by = bound",
  },
  {
    name: "RefusalIsSilent",
    before: '[] fail -> Answer(Reply("fault", 0))',
    after:
      "[] fail -> /\\ reply' = Reply(\"fault\", 0) /\\ bound' = by /\\ UNCHANGED <<steps, staged, published, sent, ended>>",
  },
] as const satisfies ReadonlyArray<Mutation>;

describeModelChecks({
  model,
  distinct: 1863,
  actionMaps: [storeActions, surroundings],
  mutations,
});

type Part = "p" | "q" | "end";
type Step =
  | Readonly<{
      kind: "send";
      at: number;
      part: Part;
      by?: 1 | 2;
      fail?: boolean;
    }>
  // Time passing, in halves of the life of an address.
  | Readonly<{ kind: "wait"; halves: 1 | 2 }>
  | Readonly<{ kind: "restart" }>;

const HALF_LIFE_MS = (TRANSFER_LIFETIME_SECONDS * 1000) / 2;
const progressSchema = z.strictObject({
  receivedThrough: z.int(),
  next: z.string(),
});
const TRACE_TYPE = "transfer-trace";
const injected = new AppError("internal", "Injected before the commit");

const linesFor = (at: number, part: Part): string =>
  [
    ...(at === 0 ?
      [{ kind: "export-begin", scope: "https://source.test/", cursor: "c" }]
    : []),
    part === "end" ?
      { kind: "export-end", count: at }
    : { id: { id: `${at}-${part}` }, type: TRACE_TYPE, body: {} },
  ]
    .map((line) => `${JSON.stringify(line)}\n`)
    .join("");

// Sends the steps over HTTP to one scope, and records what each one answered
// and what the scope then showed.
async function traceTransfer(
  engine: StorageEngine,
  commands: ReadonlyArray<Step>,
): Promise<Observation[]> {
  return withScratchLocation(async (location) => {
    let now = Date.parse("2027-01-01T00:00:00Z");
    let failing = false;
    const open = (): Promise<TypeGraphStore> =>
      engine.open({
        location,
        clock: () => new Date(now),
        beforeCommit: () => {
          if (failing) throw injected;
        },
      });
    let store = await open();
    const addresses = new Map([[0, "-/import?segmented=true"]]);
    const answered = new Set<number>();
    // When the address of each place expires.
    const expiries = new Map<number, number>();
    const trace: Observation[] = [
      { state: { published: [], reply: { code: "", next: 0 } } },
    ];
    const visible = async (): Promise<ReadonlyArray<string>> =>
      (await everyResource(store)).map(({ id }) => id.id.slice(-1));
    const send = async (step: Extract<Step, { kind: "send" }>) => {
      const { at, part, by = 1 } = step;
      failing = step.fail === true;
      const response = await serve({ store }).send(
        addresses.get(at) ?? "-/imports/never-issued",
        {
          method: "POST",
          headers: {
            "content-type": JSONL_TYPE,
            "bdp-version": PROTOCOL_VERSION,
            "bdp-request-metadata": JSON.stringify({ sender: by }),
            ...(at === 0 ? { "bdp-import-key": "transfer" } : {}),
          },
          body: linesFor(at, part),
        },
      );
      failing = false;
      switch (response.status) {
        case 202: {
          const progress = await bodyOf(response, progressSchema);
          expect(progress.receivedThrough).toBe(at + 1);
          // A retry is given the address the first reply gave.
          expect(progress.next).toBe(addresses.get(at + 1) ?? progress.next);
          addresses.set(at + 1, progress.next);
          return { code: "progress", next: at + 1 };
        }
        case 200:
          return { code: "report", next: 0 };
        case 500:
          return { code: "fault", next: 0 };
        default: {
          const { code } = await bodyOf(response, problemSchema);
          return { code, next: 0 };
        }
      }
    };
    try {
      for (const command of commands) {
        if (command.kind === "restart") {
          await store.close();
          store = await open();
          trace.push({
            action: "Restart",
            state: { published: await visible() },
          });
          continue;
        }
        if (command.kind === "wait") {
          now += command.halves * HALF_LIFE_MS;
          const last = [...expiries]
            .filter(([, expiry]) => expiry <= now)
            .map(([at]) => at)
            .at(-1);
          for (const at of expiries.keys())
            if (last !== undefined && at <= last) expiries.delete(at);
          if (last !== undefined)
            trace.push({ action: "Expire", params: [last] });
          continue;
        }
        const { at, part, by = 1 } = command;
        const settled = answered.has(at);
        const reply = await send(command);
        const fail = reply.code === "fault";
        if (
          !settled &&
          (reply.code === "progress" || reply.code === "report")
        ) {
          answered.add(at);
          const expiry = now + HALF_LIFE_MS * 2;
          expiries.set(at, expiry);
          if (reply.code === "progress") expiries.set(at + 1, expiry);
        }
        trace.push({
          action: "Send",
          params: [at, part, by, fail],
          state: {
            request: { at, part, by, fail },
            reply,
            published: await visible(),
          },
        });
      }
      return trace;
    } finally {
      await store.close();
    }
  });
}

const upload = [
  { kind: "send", at: 1, part: "p" },
  { kind: "send", at: 0, part: "p", fail: true },
  { kind: "send", at: 0, part: "p" },
  { kind: "send", at: 0, part: "p", by: 2 },
  { kind: "send", at: 1, part: "q", by: 2 },
  { kind: "send", at: 1, part: "q", fail: true },
  { kind: "restart" },
  { kind: "send", at: 1, part: "q" },
  { kind: "send", at: 0, part: "p" },
  { kind: "send", at: 0, part: "q" },
  { kind: "send", at: 1, part: "q", fail: true },
  { kind: "wait", halves: 1 },
  { kind: "send", at: 2, part: "p" },
  { kind: "send", at: 3, part: "end", fail: true },
  { kind: "wait", halves: 1 },
  { kind: "send", at: 0, part: "p" },
  { kind: "send", at: 2, part: "p" },
  { kind: "send", at: 3, part: "end" },
  { kind: "send", at: 3, part: "end" },
  { kind: "send", at: 3, part: "p" },
  { kind: "send", at: 4, part: "end" },
  { kind: "restart" },
  { kind: "send", at: 3, part: "end" },
  { kind: "wait", halves: 2 },
  { kind: "send", at: 3, part: "end" },
] as const satisfies ReadonlyArray<Step>;
const abandoned = [
  { kind: "send", at: 0, part: "p" },
  { kind: "send", at: 1, part: "p" },
  { kind: "wait", halves: 2 },
  { kind: "send", at: 2, part: "end" },
  { kind: "send", at: 0, part: "p" },
] as const satisfies ReadonlyArray<Step>;

// Mostly the next request of an upload, with retries and strays among them.
const step: fc.Arbitrary<Step> = fc.oneof(
  {
    weight: 8,
    arbitrary: fc
      .record({
        at: fc.integer({ min: 0, max: MAX_STEP }),
        part: fc.constantFrom("p" as const, "q" as const, "end" as const),
        by: fc.constantFrom(1 as const, 1 as const, 2 as const),
        fail: fc.boolean(),
      })
      .map(({ at, part, ...rest }) => ({
        kind: "send" as const,
        at,
        part: at === MAX_STEP ? ("end" as const) : part,
        ...rest,
      })),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("wait" as const),
      halves: fc.constantFrom(1 as const, 2 as const),
    }),
  },
  { weight: 1, arbitrary: fc.constant({ kind: "restart" as const }) },
);
const interrupted = fc
  .array(fc.array(step, { maxLength: 3 }), { minLength: 4, maxLength: 4 })
  .map((strays) =>
    strays.flatMap((between, at): ReadonlyArray<Step> => [
      ...between,
      { kind: "send", at, part: at === strays.length - 1 ? "end" : "p" },
    ]),
  );

describe.each(storageEngines)(
  "ImportTransfer $name HTTP conformance",
  (engine) => {
    it.each([
      { name: "an upload with retries and restarts", steps: upload },
      { name: "an abandoned upload", steps: abandoned },
    ])("matches $name", async ({ steps }) => {
      const trace = await traceTransfer(engine, steps);
      expect(model.match(trace)).toEqual(conforms(trace));
    });

    it("rejects a trace that shows a file before it is whole", async () => {
      const trace = await traceTransfer(engine, [
        { kind: "send", at: 0, part: "p" },
      ]);
      const early = { action: "Restart", state: { published: ["p"] } };
      expect(model.match([...trace, early])).toMatchObject({
        status: "mismatch",
        matched: trace.length,
      });
    });

    it("matches generated requests around an upload", async () => {
      await fc.assert(
        fc.asyncProperty(interrupted, async (steps) => {
          const trace = await traceTransfer(engine, steps);
          expect(model.match(trace)).toEqual(conforms(trace));
        }),
        { numRuns: scaledRuns({ ci: 10, local: 25 }, engine.traceRunScale) },
      );
    });

    it("gives two identical first requests one reply", async () => {
      await withScratchLocation(async (location) => {
        const store = await engine.open({ location });
        try {
          const first = {
            at: {
              kind: "first",
              key: idempotencyKeySchema.parse("transfer"),
              options: { dryRun: false, conflict: "fail" },
            },
            text: linesFor(0, "p"),
            context: "sender",
          } as const;
          const [left, right] = await Promise.all([
            store.importSegment(first),
            store.importSegment(first),
          ]);
          expect(left).toMatchObject({ ok: true, value: { kind: "progress" } });
          expect(right).toStrictEqual(left);
        } finally {
          await store.close();
        }
      });
    });
  },
);
