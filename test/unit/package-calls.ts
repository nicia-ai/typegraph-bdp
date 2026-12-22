import { z } from "zod";

import type { TypeGraphStore } from "../../src/adapters/typegraph.ts";
import {
  isLive,
  type LiveResource,
  type Resource,
} from "../../src/contracts.ts";
import type { Reply } from "../../src/contracts/calls.ts";
import { AppError } from "../../src/errors.ts";
import { problemOf } from "../../src/problems.ts";
import { requireDefined } from "../../src/result.ts";
import { core, idOf, resourceOf, send, wholeLog } from "./core-calls.ts";
import type { StorageEngine } from "./storage-engines.ts";
import { fullPage, success, withStore } from "./storage-engines.ts";

// Calls of the built-in packages' operations, each made as some actor.

export type Members = Readonly<Record<string, unknown>>;
type Outcome = Reply["outcome"];

// Two actors, whom only their IDs tell apart.
export const ADA = "urn:people:ada";
export const BOB = "urn:people:bob";
export const START = Date.parse("2026-06-01T12:00:00.000Z");

export type Scope = Readonly<{
  store: TypeGraphStore;
  // Moves the clock every later Call reads.
  advance: (milliseconds: number) => void;
  // An operation's whole outcome, as "package/member".
  outcome: (
    operation: string,
    args?: Members,
    actor?: string,
  ) => Promise<Outcome>;
  // The value of an operation that succeeded.
  value: (
    operation: string,
    args?: Members,
    actor?: string,
  ) => Promise<unknown>;
  // The error an operation declared, or the code of the fault it settled as.
  refusal: (
    operation: string,
    args?: Members,
    actor?: string,
  ) => Promise<unknown>;
  create: (type: string, id: string, body: Members) => Promise<LiveResource>;
  merge: (id: string, value: Members, actor?: string) => Promise<Outcome>;
  body: (id: string) => Promise<LiveResource["body"]>;
  // The latest revision of an ID, which may be a tombstone.
  latest: (id: string) => Promise<Resource>;
  // The IDs changed since the last time this was asked.
  changed: () => Promise<ReadonlyArray<string>>;
}>;

export async function withScope(
  engine: StorageEngine,
  run: (scope: Scope) => Promise<void>,
): Promise<void> {
  let now = START;
  await withStore(
    engine.open({ clock: () => new Date(now) }),
    async (store) => {
      let seen = 0;
      const outcome: Scope["outcome"] = async (operation, args = {}, actor) => {
        const result = await send(store, idOf(`sys/packages/${operation}`), {
          arguments: args,
          ...(actor === undefined ?
            {}
          : {
              provenance: {
                principals: [{ id: actor, displayName: "Same name" }],
              },
            }),
        });
        // A refusal before dispatch reads like the fault it would settle as.
        return result.ok ?
            result.value.outcome
          : { kind: "fault", problem: problemOf(result.error) };
      };
      const value: Scope["value"] = async (operation, args, actor) => {
        const settled = await outcome(operation, args, actor);
        if (settled.kind === "success") return settled.value;
        throw new AppError(
          "internal",
          `${operation}: ${JSON.stringify(settled)}`,
        );
      };
      await run({
        store,
        advance: (milliseconds) => {
          now += milliseconds;
        },
        outcome,
        value,
        refusal: async (operation, args, actor) => {
          const settled = await outcome(operation, args, actor);
          return (
            settled.kind === "failure" ? settled.error
            : settled.kind === "fault" ? settled.problem.code
            : settled
          );
        },
        create: async (type, id, body) => {
          const created = resourceOf(
            await core(store, "create", {
              type,
              body,
              requestedId: { kind: "exact", value: id },
            }),
          );
          return requireDefined(isLive(created) ? created : undefined, id);
        },
        merge: (id, edit, actor) =>
          outcome(
            "core/update",
            { target: { id }, body: { kind: "merge", value: edit } },
            actor,
          ),
        body: async (id) => {
          const resource = success(await store.get({ id: idOf(id) }));
          return requireDefined(isLive(resource) ? resource : undefined, id)
            .body;
        },
        latest: async (id) => {
          const history = success(
            await store.revisions({ ...fullPage, id: idOf(id) }),
          );
          return requireDefined(history.items.at(-1), id);
        },
        changed: async () => {
          const events = await wholeLog(store);
          const fresh = events.slice(seen);
          seen = events.length;
          return fresh.flatMap((event) =>
            event.kind === "call-enter" || event.kind === "call-leave" ?
              []
            : [event.subject.id],
          );
        },
      });
    },
  );
}

export const issue = (title: string, members: Members = {}): Members => ({
  title,
  status: "open",
  priority: 2,
  ...members,
});

export const ref = (id: string): Members => ({ id });

// The identities a result names, as representations, references or summaries.
const named = z.union([
  z.looseObject({ id: z.string() }).transform(({ id }) => id),
  z
    .looseObject({ id: z.looseObject({ id: z.string() }) })
    .transform(({ id }) => id.id),
  z
    .looseObject({ ref: z.looseObject({ id: z.string() }) })
    .transform(({ ref: { id } }) => id),
]);
export const idsIn = (value: unknown): ReadonlyArray<string> =>
  z.array(named).parse(value);
