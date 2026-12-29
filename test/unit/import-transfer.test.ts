import { describe, expect, it } from "vitest";

import {
  firstStep,
  type ImportStep,
  importStepSchema,
  planSegment,
  type SegmentReply,
  type SegmentRequest,
  settleStep,
  STEP_PHASES,
  TRANSFER_REFUSALS,
} from "../../src/domain/import-transfer.ts";
import { requireDefined } from "../../src/result.ts";

const options = { dryRun: false, conflict: "fail" } as const;
const of = {
  transfer: "00000000-0000-4000-8000-000000000001",
  context: "sender",
  ...options,
};
const progress = { kind: "progress", receivedThrough: 1, next: "n" } as const;
const issued = firstStep(of);
const states = {
  unknown: undefined,
  issued,
  settled: { phase: "settled", of, digest: "d1", reply: progress },
  expired: { phase: "expired" },
} as const satisfies Readonly<Record<string, ImportStep | undefined>>;

const first = { digest: "d1", context: "sender", options };
const requests = {
  first,
  next: { digest: "d1", context: "sender" },
  "other bytes": { ...first, digest: "d2" },
  "other metadata": { ...first, context: "stranger" },
  "another policy": { ...first, options: { ...options, conflict: "skip" } },
  "a dry run": { ...first, options: { ...options, dryRun: true } },
} as const satisfies Readonly<Record<string, SegmentRequest>>;

const ACCEPT = { ok: true, value: { kind: "accept", step: issued } } as const;
const REPLAY = {
  ok: true,
  value: { kind: "replay", reply: progress },
} as const;
const no = (code: (typeof TRANSFER_REFUSALS)[number]) =>
  ({ ok: false, error: { code } }) as const;
const MISMATCH = no("invalid-parameter");
type Outcome = typeof ACCEPT | typeof REPLAY | ReturnType<typeof no>;
type Row = Readonly<Record<keyof typeof requests, Outcome>>;
const always = (outcome: Outcome): Row => ({
  first: outcome,
  next: outcome,
  "other bytes": outcome,
  "other metadata": outcome,
  "another policy": outcome,
  "a dry run": outcome,
});

// Every state of a step and every request, with the one outcome each pair has.
const expected: Readonly<Record<keyof typeof states, Row>> = {
  unknown: always(no("resource-not-found")),
  expired: always(no("cursor-expired")),
  issued: {
    ...always(ACCEPT),
    "other metadata": MISMATCH,
    "another policy": MISMATCH,
    "a dry run": MISMATCH,
  },
  settled: { ...always(MISMATCH), first: REPLAY, next: REPLAY },
};

const frozen = <T extends object>(value: T): T => Object.freeze(value);

describe("a step of a segmented import", () => {
  it.each(
    Object.entries(expected).flatMap(([state, row]) =>
      Object.entries(row).map(([name, outcome]) => ({ state, name, outcome })),
    ),
  )("while $state answers $name", ({ state, name, outcome }) => {
    const step = new Map<string, ImportStep | undefined>(
      Object.entries(states),
    ).get(state);
    const request = requireDefined(
      new Map<string, SegmentRequest>(Object.entries(requests)).get(name),
      name,
    );
    expect(
      planSegment(step === undefined ? undefined : frozen(step), request),
    ).toMatchObject(outcome);
  });

  it("covers every phase and every refusal", () => {
    expect(Object.keys(states).toSorted()).toStrictEqual(
      ["unknown", ...STEP_PHASES].toSorted(),
    );
    const refused = Object.values(expected)
      .flatMap((row) => Object.values(row))
      .flatMap((outcome) => (outcome.ok ? [] : [outcome.error.code]));
    expect([...new Set(refused)].toSorted()).toStrictEqual(
      TRANSFER_REFUSALS.toSorted(),
    );
  });

  it("settles with its reply, and issues the next step unless the file is closed", () => {
    const step = frozen({ ...issued, position: 1, records: 4, bytes: 90 });
    const settle = (reply: SegmentReply) =>
      settleStep(step, {
        digest: "d",
        records: 2,
        bytes: 10,
        mode: "data-only",
        reply,
      });
    const onward = settle(progress);
    expect(onward).toStrictEqual({
      settled: { phase: "settled", of, digest: "d", reply: progress },
      issued: {
        phase: "issued",
        of,
        position: 2,
        records: 6,
        bytes: 100,
        mode: "data-only",
      },
    });
    const report = {
      kind: "report",
      report: {
        imported: 6,
        created: 6,
        updated: 0,
        unchanged: 0,
        skipped: 0,
        conflicts: [],
      },
    } as const;
    const closed = settle(report);
    expect(closed).toStrictEqual({
      settled: { phase: "settled", of, digest: "d", reply: report },
    });
    for (const kept of [onward.settled, onward.issued, closed.settled])
      expect(importStepSchema.safeParse(kept).success).toBe(true);
  });
});
