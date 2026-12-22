import fc from "fast-check";
import { describe, expect, it } from "vitest";

import type { Metadata } from "../../src/contracts.ts";
import {
  applyIssue,
  CLAIM_LEASE_MS,
  deferredUntil,
  hasClosed,
  ISSUE_PHASES,
  ISSUE_REFUSALS,
  type IssueEffect,
  type IssueEvent,
  type IssueRefusal,
  issueState,
  planIssue,
} from "../../src/domain/issue-lifecycle.ts";
import { propertyRuns } from "./property-budget.ts";

const NOW = "2026-06-01T12:00:00.000Z";
const later = (milliseconds: number): string =>
  new Date(Date.parse(NOW) + milliseconds).toISOString();
const base = { title: "t", status: "open", priority: 1 };

// Every phase as an issue stores it, held by the actor or by someone else.
const bodies = {
  unassigned: base,
  "assigned: own": { ...base, assignee: "me" },
  "assigned: other": { ...base, assignee: "other" },
  "claimed: own": { ...base, assignee: "me", leaseExpiresAt: later(1) },
  "claimed: other": { ...base, assignee: "other", leaseExpiresAt: later(1) },
  "lapsed: own": { ...base, assignee: "me", leaseExpiresAt: NOW },
  "lapsed: other": { ...base, assignee: "other", leaseExpiresAt: NOW },
  closed: { ...base, status: "closed", closedAt: NOW, assignee: "me" },
} as const satisfies Readonly<Record<string, Metadata>>;

const events = {
  claim: { kind: "claim" },
  heartbeat: { kind: "heartbeat" },
  release: { kind: "release" },
  "release: naming other": { kind: "release", ifAssignee: "other" },
  reclaim: { kind: "reclaim" },
  close: { kind: "close", force: false },
  "close: forced": { kind: "close", force: true },
  reopen: { kind: "reopen" },
  defer: { kind: "defer" },
  reassign: { kind: "reassign" },
  restore: { kind: "restore" },
} as const satisfies Readonly<Record<string, IssueEvent>>;

// In the order of `bodies`.
const specified: Readonly<
  Record<keyof typeof events, ReadonlyArray<IssueEffect | IssueRefusal>>
> = {
  claim: [
    "claim",
    "claim",
    "already-claimed",
    "claim",
    "already-claimed",
    "claim",
    "claim",
    "closed",
  ],
  heartbeat: [
    "not-claimed",
    "not-claimed",
    "not-claimed",
    "renew",
    "not-owner",
    "lease-expired",
    "not-owner",
    "not-claimed",
  ],
  release: [
    "not-claimed",
    "release",
    "not-owner",
    "release",
    "not-owner",
    "release",
    "not-owner",
    "not-claimed",
  ],
  "release: naming other": [
    "not-claimed",
    "not-owner",
    "release",
    "not-owner",
    "not-owner",
    "not-owner",
    "release",
    "not-claimed",
  ],
  reclaim: [
    "lease-active",
    "lease-active",
    "lease-active",
    "lease-active",
    "lease-active",
    "release",
    "release",
    "lease-active",
  ],
  close: [
    "close",
    "close",
    "close",
    "close",
    "held",
    "close",
    "close",
    "closed",
  ],
  "close: forced": [
    "close",
    "close",
    "close",
    "close",
    "close",
    "close",
    "close",
    "closed",
  ],
  reopen: [
    "not-closed",
    "not-closed",
    "not-closed",
    "not-closed",
    "not-closed",
    "not-closed",
    "not-closed",
    "reopen",
  ],
  defer: [
    "end-lease",
    "release",
    "end-lease",
    "release",
    "held",
    "release",
    "end-lease",
    "closed",
  ],
  reassign: [
    "end-lease",
    "end-lease",
    "end-lease",
    "end-lease",
    "held",
    "end-lease",
    "end-lease",
    "end-lease",
  ],
  restore: [
    "end-lease",
    "end-lease",
    "end-lease",
    "held",
    "held",
    "end-lease",
    "end-lease",
    "end-lease",
  ],
};

describe("issue lifecycle", () => {
  it.each(Object.entries(events))(
    "plans %s from every state",
    (name, event) => {
      expect(
        Object.entries(bodies).map(([slot, body]) => {
          const planned = planIssue(issueState(body, NOW), event, "me");
          return [slot, planned.ok ? planned.value : planned.error];
        }),
      ).toEqual(
        Object.keys(bodies).map((slot, index) => [
          slot,
          Object.entries(specified).find(([key]) => key === name)?.[1][index],
        ]),
      );
    },
  );

  it("covers every phase and every refusal", () => {
    expect(
      new Set(Object.values(bodies).map((body) => issueState(body, NOW).phase)),
    ).toEqual(new Set(ISSUE_PHASES));
    const answers = new Set<string>(Object.values(specified).flat());
    expect(ISSUE_REFUSALS.filter((code) => !answers.has(code))).toEqual([]);
  });

  it("leaves whole states, whatever events an issue goes through", () => {
    const step = fc.record({
      event: fc.constantFrom(...Object.values(events)),
      actor: fc.constantFrom("me", "other"),
      wait: fc.constantFrom(0, 1000, CLAIM_LEASE_MS),
    });
    fc.assert(
      fc.property(fc.array(step, { maxLength: 12 }), (steps) => {
        let body: Metadata = base;
        let now = 0;
        for (const { event, actor, wait } of steps) {
          now += wait;
          const at = later(now);
          const before = structuredClone(body);
          const state = issueState(body, at);
          const planned = planIssue(state, event, actor);
          const next =
            planned.ok ? applyIssue(body, planned.value, { actor, at }) : body;
          expect(body).toEqual(before);
          // Nobody loses a live claim to another actor, unless by force.
          const isProtected =
            state.phase === "claimed" &&
            state.holder !== actor &&
            !(event.kind === "close" && event.force);
          expect(isProtected ? next : before).toEqual(before);
          body = next;
          // A lease has a holder and an end, and no closed issue has one.
          const isLeased = "leaseExpiresAt" in body;
          expect("heartbeatAt" in body).toBe(isLeased);
          expect(isLeased && (hasClosed(body) || !("assignee" in body))).toBe(
            false,
          );
          expect(hasClosed(body)).toBe(body["status"] === "closed");
        }
      }),
      { numRuns: propertyRuns({ ci: 500, local: 100 }) },
    );
  });

  it("puts work off until a time, or until its status changes", () => {
    const until = later(1000);
    const working = { ...base, status: "in_progress" };
    expect(deferredUntil(working, until)).toMatchObject({
      status: "open",
      deferUntil: until,
    });
    expect(deferredUntil({ ...working, deferUntil: until }, undefined)).toEqual(
      {
        ...base,
        status: "deferred",
      },
    );
    expect(deferredUntil({ ...base, status: "review" }, until)).toMatchObject({
      status: "review",
    });
  });
});
