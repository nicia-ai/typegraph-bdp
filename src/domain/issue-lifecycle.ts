import type { JsonValue, Metadata } from "../contracts.ts";
import { assertNever, err, ok, type Result } from "../result.ts";
import { memberOf, withMembers } from "./json.ts";

// The default workflow of an issue and the claim on it. What an issue stores
// says which state it is in, an event either is refused or names its effect,
// and the effect gives the whole body to store.

export const ISSUE_STATUS = {
  open: "open",
  inProgress: "in_progress",
  deferred: "deferred",
  closed: "closed",
} as const;

export const CLAIM_LEASE_MS = 30 * 60 * 1000;

export const ISSUE_PHASES = [
  "unassigned",
  // Someone's to do, with no lease that keeps others from it.
  "assigned",
  "claimed",
  // Claimed under a lease that has run out.
  "lapsed",
  "closed",
] as const;
export type IssueState =
  | Readonly<{ phase: "unassigned" | "closed" }>
  | Readonly<{ phase: "assigned" | "claimed" | "lapsed"; holder: string }>;

export type IssueEvent =
  | Readonly<{ kind: "claim" | "heartbeat" | "reclaim" | "reopen" | "defer" }>
  // An edit that gives the issue to someone else, or to no one.
  | Readonly<{ kind: "reassign" }>
  // A backup's record of the issue taking the place of what is stored.
  | Readonly<{ kind: "restore" }>
  // Naming the assignee frees an assignment nobody holds a lease on.
  | Readonly<{ kind: "release"; ifAssignee?: string | undefined }>
  | Readonly<{ kind: "close"; force: boolean }>;

export const ISSUE_REFUSALS = [
  "closed",
  "not-closed",
  "already-claimed",
  "not-claimed",
  "not-owner",
  "held",
  "lease-active",
  "lease-expired",
] as const;
export type IssueRefusal = (typeof ISSUE_REFUSALS)[number];

export type IssueEffect =
  "claim" | "renew" | "release" | "end-lease" | "close" | "reopen";

type Acting = Readonly<{ actor: string; at: string }>;

const text = (body: JsonValue, name: string): string | undefined => {
  const value = memberOf(body, name);
  return typeof value === "string" ? value : undefined;
};

export const statusOf = (body: JsonValue): string | undefined =>
  text(body, "status");
export const assigneeOf = (body: JsonValue): string | undefined =>
  text(body, "assignee");

// The time an issue closed is what says it is closed. A status that says so
// alone is an edit still to be completed.
export const hasClosed = (body: JsonValue): boolean =>
  text(body, "closedAt") !== undefined;
export const isDone = (body: JsonValue): boolean =>
  statusOf(body) === ISSUE_STATUS.closed;

export function issueState(body: JsonValue, at: string): IssueState {
  if (hasClosed(body)) return { phase: "closed" };
  const holder = assigneeOf(body);
  if (holder === undefined) return { phase: "unassigned" };
  const expires = text(body, "leaseExpiresAt");
  if (expires === undefined) return { phase: "assigned", holder };
  return {
    phase: Date.parse(expires) > Date.parse(at) ? "claimed" : "lapsed",
    holder,
  };
}

export function planIssue(
  state: IssueState,
  event: IssueEvent,
  actor: string,
): Result<IssueEffect, IssueRefusal> {
  const holder = "holder" in state ? state.holder : undefined;
  const isHeld = state.phase === "claimed" && holder !== actor;
  switch (event.kind) {
    case "claim":
      if (state.phase === "closed") return err("closed");
      return (
          holder === undefined || holder === actor || state.phase === "lapsed"
        ) ?
          ok("claim")
        : err("already-claimed");
    case "heartbeat":
      if (state.phase !== "claimed" && state.phase !== "lapsed")
        return err("not-claimed");
      if (holder !== actor) return err("not-owner");
      return state.phase === "lapsed" ? err("lease-expired") : ok("renew");
    case "release":
      if (holder === undefined) return err("not-claimed");
      return isHeld || holder !== (event.ifAssignee ?? actor) ?
          err("not-owner")
        : ok("release");
    case "reclaim":
      return state.phase === "lapsed" ? ok("release") : err("lease-active");
    case "close":
      if (state.phase === "closed") return err("closed");
      return isHeld && !event.force ? err("held") : ok("close");
    case "reopen":
      return state.phase === "closed" ? ok("reopen") : err("not-closed");
    case "defer":
      if (state.phase === "closed") return err("closed");
      if (isHeld) return err("held");
      return ok(holder === actor ? "release" : "end-lease");
    case "reassign":
      return isHeld ? err("held") : ok("end-lease");
    case "restore":
      return state.phase === "claimed" ? err("held") : ok("end-lease");
    default:
      return assertNever(event);
  }
}

const NO_LEASE = {
  leaseExpiresAt: undefined,
  heartbeatAt: undefined,
  leaseGrantedNode: undefined,
} as const;

const leaseFrom = (at: string): Metadata => ({
  heartbeatAt: at,
  leaseExpiresAt: new Date(Date.parse(at) + CLAIM_LEASE_MS).toISOString(),
});

export function applyIssue(
  body: Metadata,
  effect: IssueEffect,
  { actor, at }: Acting,
): Metadata {
  switch (effect) {
    case "claim":
      return withMembers(body, {
        ...leaseFrom(at),
        assignee: actor,
        status: ISSUE_STATUS.inProgress,
        startedAt: text(body, "startedAt") ?? at,
      });
    case "renew":
      return withMembers(body, leaseFrom(at));
    case "release":
      return withMembers(body, {
        ...NO_LEASE,
        assignee: undefined,
        ...(statusOf(body) === ISSUE_STATUS.inProgress ?
          { status: ISSUE_STATUS.open }
        : {}),
      });
    case "end-lease":
      return withMembers(body, NO_LEASE);
    case "close":
      return withMembers(body, {
        ...NO_LEASE,
        status: ISSUE_STATUS.closed,
        closedAt: at,
      });
    case "reopen":
      return withMembers(body, {
        ...NO_LEASE,
        assignee: undefined,
        closedAt: undefined,
        closeReason: undefined,
        closedBySession: undefined,
        ...(isDone(body) ? { status: ISSUE_STATUS.open } : {}),
      });
    default:
      return assertNever(effect);
  }
}

const WAITING: ReadonlyArray<string | undefined> = [
  ISSUE_STATUS.inProgress,
  ISSUE_STATUS.deferred,
];

// Work put off until a time. Without one the status itself holds it back, until
// it is changed.
export const deferredUntil = (
  body: Metadata,
  until: string | undefined,
): Metadata =>
  withMembers(body, {
    deferUntil: until,
    ...(until === undefined ? { status: ISSUE_STATUS.deferred }
    : WAITING.includes(statusOf(body)) ? { status: ISSUE_STATUS.open }
    : {}),
  });
