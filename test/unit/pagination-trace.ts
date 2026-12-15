import type { Observation } from "everystate";
import { expect } from "vitest";
import { z } from "zod";

import {
  type ChangeEvent,
  changeEventSchema,
  deleteResultSchema,
  type Filter,
  pageLimitSchema,
  type Resource,
  resourceIdSchema,
  resourceRefSchema,
  resourceSchema,
} from "../../src/contracts.ts";
import { openBdpHandler } from "../../src/http/handler.ts";
import { assertNever, requireDefined } from "../../src/result.ts";
import { bodyOf, linesOf, pageOf } from "./conformance-wire.ts";
import type { StorageEngine } from "./storage-engines.ts";
import { expectExtends } from "./tla-model.ts";

export const listCap = 1;
type TraceId = "a" | "b" | "c";
type Selection = "all" | "one" | "two";
type Body = 0 | 1 | 2;
type Row = Readonly<{ id: string; at: number; body: Body }>;
// A page continues the last cursor any page carried when `resume` is set. An
// enumeration that resumes with no selection sends `after` alone.
export type PageRead =
  | Readonly<{
      kind: "enumerate";
      selection?: Selection;
      cap: number;
      resume?: boolean;
    }>
  | Readonly<{ kind: "revisions"; id: TraceId; cap: number; resume?: boolean }>
  | Readonly<{ kind: "changes"; after: number; limit?: number }>;
export type PageCommand =
  PageRead | Readonly<{ kind: "write"; id: TraceId; body: Body }>;

const baseUrl = "https://pagination.example.test/scope/";
const traceType = "pagination-trace";
const traceTypeId = resourceIdSchema.parse(traceType);
const liveBodySchema = z.union([z.literal(1), z.literal(2)]);
const problemSchema = z
  .object({ code: z.string(), status: z.number() })
  .readonly();
const resourcePage = pageOf(resourceSchema);
const blankReply = { code: "", status: 0, items: [], cursor: false };

function representationBody(resource: Resource): Body {
  expect(resource.type).toBe(traceType);
  if (resource.retired === true) {
    expect(resource.body).toBeNull();
    return 0;
  }
  return liveBodySchema.parse(resource.body);
}

function changeRow(event: ChangeEvent): Row {
  const body =
    event.kind === "created" ? representationBody(event.representation)
    : event.kind === "updated" ?
      representationBody(event.content.representation)
    : 0;
  return { id: event.subject.id, at: event.ordinal, body };
}

const bodyIs = (value: Body): Filter[number] => ({
  kind: "compare",
  field: ["body"],
  op: "eq",
  value,
});

// Selections spell the type condition differently, so the model checks lists
// read from the type index (is-type) and lists filtered row by row alike.
function filter(selection: Selection): Filter {
  switch (selection) {
    case "all":
      return [{ kind: "is-type", type: { type: traceTypeId }, match: "exact" }];
    case "one":
      return [{ kind: "is-type", type: { type: traceTypeId } }, bodyIs(1)];
    case "two":
      return [
        { kind: "compare", field: ["type"], op: "eq", value: traceType },
        bodyIs(2),
      ];
    default:
      return assertNever(selection);
  }
}

type PageRequest = Readonly<{
  action: string;
  params: unknown[];
  request: Readonly<{
    stream: PageRead["kind"];
    selection: string;
    cap: number;
    resume: boolean;
    after: number;
    limited: boolean;
  }>;
  path: string;
}>;

function pageRequest(
  command: PageRead,
  cursor: string | undefined,
): PageRequest {
  if (command.kind === "changes") {
    const { after, limit } = command;
    const query = new URLSearchParams({ after: String(after) });
    if (limit !== undefined) query.set("limit", String(limit));
    const limited = limit !== undefined;
    const cap = limit ?? 0;
    return {
      action: "Changes",
      params: [after, limited, cap],
      request: {
        stream: "changes",
        selection: "",
        cap,
        resume: false,
        after,
        limited,
      },
      path: `-/changes?${query.toString()}`,
    };
  }
  const { kind, cap } = command;
  const resume = command.resume ?? false;
  const query = new URLSearchParams({ limit: String(cap) });
  if (resume) query.set("after", cursor ?? "missing-cursor");
  const page = { cap, resume, after: 0, limited: true };
  if (kind === "revisions")
    return {
      action: "Revisions",
      params: [command.id, cap, resume],
      request: { stream: kind, selection: command.id, ...page },
      path: `${command.id}/-/revisions?${query.toString()}`,
    };
  const { selection } = command;
  if (selection !== undefined)
    query.set("where", JSON.stringify(filter(selection)));
  return {
    action: "Enumerate",
    params: [selection ?? "", cap, resume],
    request: { stream: kind, selection: selection ?? "", ...page },
    path: `-/enumerate?${query.toString()}`,
  };
}

const observed = (
  read: Pick<PageRequest, "action" | "params" | "request">,
  reply: object,
): Observation => ({
  action: read.action,
  params: read.params,
  state: { request: read.request, reply },
});

export async function tracePages(
  engine: StorageEngine,
  commands: ReadonlyArray<PageCommand>,
): Promise<Observation[]> {
  const store = await engine.open();
  const handle = await openBdpHandler({
    service: store,
    baseUrl,
    maxListLimit: pageLimitSchema.parse(listCap),
    openapi: "{}",
    mintCause: () => "pagination",
  });
  const send = (path: string, init?: RequestInit) =>
    handle(new Request(new URL(path, baseUrl), init));
  let changes: ReadonlyArray<ChangeEvent> = [];
  let cursor: string | undefined;
  const trace: Observation[] = [{ state: { log: [], reply: blankReply } }];

  function readRow(resource: Resource): Row {
    const event = requireDefined(
      changes.find(
        ({ subject }) =>
          subject.id === resource.id.id && subject.rev === resource.id.rev,
      ),
      "Page returned a revision absent from the independently observed changefeed",
    );
    const projected = {
      id: resource.id.id,
      body: representationBody(resource),
      at: event.ordinal,
    };
    expect(projected).toEqual(changeRow(event));
    return projected;
  }

  try {
    for (const command of commands) {
      if (command.kind === "write") {
        const reply = await send(command.id, {
          method: command.body === 0 ? "DELETE" : "PUT",
          ...(command.body === 0 ?
            {}
          : {
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ type: traceType, body: command.body }),
            }),
        });
        expect(reply.status).toBe(200);
        const ref =
          command.body === 0 ?
            await bodyOf(reply, deleteResultSchema)
          : await bodyOf(reply, resourceRefSchema);
        const log = await linesOf(await send("-/changes"), changeEventSchema);
        expectExtends(changes, log, "Change log");
        expect(log).toHaveLength(changes.length + 1);
        const last = requireDefined(
          log.at(-1),
          "Write missing from change log",
        );
        expect(last.subject).toMatchObject({ id: command.id, rev: ref.rev });
        expect(last.transaction).toBe(reply.headers.get("BDP-Transaction"));
        expect(last.ordinal).toBe(log.length);
        changes = log;
        trace.push({
          action: "Write",
          params: [command.id, command.body],
          state: { log: changes.map(changeRow) },
        });
        continue;
      }

      const read = pageRequest(command, cursor);
      const response = await send(read.path);
      if (!response.ok) {
        const problem = await bodyOf(response, problemSchema);
        expect(problem.status).toBe(response.status);
        trace.push(observed(read, { ...blankReply, ...problem }));
        continue;
      }
      if (command.kind === "changes") {
        const events = await linesOf(response, changeEventSchema);
        for (const event of events)
          expect(event).toEqual(changes[event.ordinal - 1]);
        trace.push(
          observed(read, {
            code: "ok",
            status: response.status,
            items: events.map(changeRow),
            cursor: false,
          }),
        );
        continue;
      }
      expect(response.headers.get("cache-control")).toBe("no-store");
      const page = await bodyOf(response, resourcePage);
      if (page.cursor !== undefined) cursor = page.cursor;
      trace.push(
        observed(read, {
          code: "ok",
          status: response.status,
          items: page.items.map(readRow),
          cursor: page.cursor !== undefined,
        }),
      );
    }
    return trace;
  } finally {
    await store.close();
  }
}
