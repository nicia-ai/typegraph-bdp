import type { Observation } from "everystate";
import { expect } from "vitest";
import { z } from "zod";

import { isLive, type Resource, resourceSchema } from "../../src/contracts.ts";
import { problemSchema, replySchema } from "../../src/contracts/calls.ts";
import {
  type ChangeEvent,
  changeEventSchema,
  exportBeginSchema,
  exportEndSchema,
} from "../../src/contracts/transfer.ts";
import { createBdpHandler } from "../../src/http/handler.ts";
import { assertNever, requireDefined } from "../../src/result.ts";
import { bodyOf, jsonRequest, linesOf, nextOf } from "./http-fixture.ts";
import type { StorageEngine } from "./storage-engines.ts";
import { expectExtends } from "./tla-model.ts";

const ids = ["a", "b", "c"] as const;
type TraceId = (typeof ids)[number];
type Body = 0 | 1 | 2;
type Row = Readonly<{ kind: string; id: string; body: Body; at: number }>;

// `resume` continues the last window any read left open, at that window's own
// cursor whatever read asks.
export type PageRead =
  | Readonly<{
      kind: "revisions";
      id: TraceId;
      limit: number;
      resume?: boolean;
    }>
  | Readonly<{
      kind: "export";
      file: "current" | "history";
      limit: number;
      resume?: boolean;
    }>
  | Readonly<{ kind: "list"; after?: TraceId; limit: number }>
  | Readonly<{ kind: "changes"; after: number; limit: number }>;
export type PageCommand =
  PageRead | Readonly<{ kind: "write"; id: TraceId; body: Body }>;

const baseUrl = "https://pagination.example.test/scope/";
const traceType = "pagination-trace";
const bodySchema = z.union([z.literal(1), z.literal(2)]);
const blankRequest = { read: "", of: "", limit: 0, resume: false, after: 0 };
const blankReply = { code: "", items: [], next: false, cut: 0, count: 0 };

function bodyIn(resource: Resource): Body {
  expect(resource.type).toBe(traceType);
  return isLive(resource) ? bodySchema.parse(resource.body) : 0;
}

function rowOf(event: ChangeEvent): Row {
  const at = event.ordinal;
  switch (event.kind) {
    case "call-enter":
    case "call-leave":
      return { kind: event.kind, id: "", body: 0, at };
    case "deleted":
      return { kind: "revision", id: event.subject.id, body: 0, at };
    case "created":
    case "updated": {
      const resource =
        event.kind === "created" ?
          event.representation
        : event.content.representation;
      const body = bodyIn(resource);
      return { kind: "revision", id: event.subject.id, body, at };
    }
    default:
      return assertNever(event);
  }
}

type PageRequest = Readonly<{
  action: string;
  params: unknown[];
  request: typeof blankRequest;
  path: string;
}>;

function pageRequest(
  command: PageRead,
  cursor: string | undefined,
): PageRequest {
  const { kind: read, limit } = command;
  const query = new URLSearchParams({ limit: String(limit) });
  const address = (path: string) => `${path}?${query.toString()}`;
  const request = { ...blankRequest, read, limit };
  switch (command.kind) {
    case "list": {
      const after =
        command.after === undefined ? 0 : ids.indexOf(command.after) + 1;
      if (command.after !== undefined) query.set("after", command.after);
      return {
        action: "List",
        params: [after, limit],
        request: { ...request, after },
        path: address("-/list"),
      };
    }
    case "changes": {
      const { after } = command;
      query.set("after", String(after));
      return {
        action: "Changes",
        params: [after, limit],
        request: { ...request, after },
        path: address("-/changes"),
      };
    }
    case "revisions":
    case "export": {
      const { resume = false } = command;
      if (resume) query.set("after", cursor ?? "missing-cursor");
      if (command.kind === "export" && command.file === "history")
        query.set("history", "true");
      const of = command.kind === "export" ? command.file : command.id;
      return {
        action: command.kind === "export" ? "Export" : "Revisions",
        params: [of, limit, resume],
        request: { ...request, of, resume },
        path: address(
          command.kind === "export" ? "-/export" : `${of}/-/revisions`,
        ),
      };
    }
    default:
      return assertNever(command);
  }
}

const fileLine = z.union([exportBeginSchema, exportEndSchema, resourceSchema]);

// A backup segment: what opens it, its records and what closes it.
async function readSegment(
  response: Response,
): Promise<
  Readonly<{ records: ReadonlyArray<Resource>; cut: number; count: number }>
> {
  const lines = await linesOf(response, fileLine);
  const records: Resource[] = [];
  let cut = 0;
  let count = 0;
  for (const [index, line] of lines.entries()) {
    if (!("kind" in line)) {
      records.push(line);
      continue;
    }
    if (line.kind === "export-begin") {
      expect(index).toBe(0);
      cut = requireDefined(line.changeOrdinal, "The file names no cut");
    } else {
      expect(index).toBe(lines.length - 1);
      count = line.count;
    }
  }
  return { records, cut, count };
}

export async function tracePages(
  engine: StorageEngine,
  commands: ReadonlyArray<PageCommand>,
): Promise<Observation[]> {
  const store = await engine.open();
  const handle = createBdpHandler({ store, baseUrl });
  const send = (path: string, init?: RequestInit) =>
    handle(new Request(new URL(path, baseUrl), init));
  let events: ReadonlyArray<ChangeEvent> = [];
  let cursor: string | undefined;
  const trace: Observation[] = [{ state: { log: [], reply: blankReply } }];

  function rowFor(resource: Resource): Row {
    const row = rowOf(
      requireDefined(
        events.find(
          (event) =>
            "subject" in event &&
            event.subject.id === resource.id.id &&
            event.subject.rev === resource.id.rev,
        ),
        "A page returned a revision the change log lacks",
      ),
    );
    expect(bodyIn(resource)).toBe(row.body);
    return row;
  }

  async function write(id: TraceId, body: Body): Promise<void> {
    const member = body === 0 ? "delete" : "update";
    const response = await send(
      `sys/packages/core/${member}/-/call`,
      jsonRequest({
        arguments:
          body === 0 ?
            { target: { id } }
          : {
              target: { id },
              type: traceType,
              body: { kind: "replace", value: body },
              upsert: true,
            },
      }),
    );
    const reply = await bodyOf(response, replySchema);
    expect(reply.outcome.kind).toBe("success");
    const log = await linesOf(await send("-/changes"), changeEventSchema);
    expectExtends(events, log, "Change log");
    expect(log).toHaveLength(events.length + 3);
    expect(log.at(-2)).toMatchObject({
      subject: { id },
      transaction: reply.transaction,
    });
    events = log;
  }

  async function read(command: PageRead, path: string): Promise<object> {
    const response = await send(path);
    if (!response.ok) {
      const { code, status } = await bodyOf(response, problemSchema);
      expect(status).toBe(response.status);
      expect(response.headers.has("link")).toBe(false);
      return { ...blankReply, code };
    }
    const next = nextOf(response);
    if (next !== undefined)
      cursor = new URL(next).searchParams.get("after") ?? undefined;
    const reply = { ...blankReply, code: "ok", next: next !== undefined };
    switch (command.kind) {
      case "list": {
        const items = await bodyOf(response, z.array(resourceSchema));
        // Installed descriptors follow every trace ID and fill the window.
        const held = items.filter(({ type }) => type === traceType);
        return { ...reply, items: held.map(rowFor) };
      }
      case "changes": {
        const items = await linesOf(response, changeEventSchema);
        for (const event of items)
          expect(event).toEqual(events[event.ordinal - 1]);
        return { ...reply, items: items.map(rowOf) };
      }
      case "revisions": {
        const items = await bodyOf(response, z.array(resourceSchema));
        return { ...reply, items: items.map(rowFor) };
      }
      case "export": {
        const { records, cut, count } = await readSegment(response);
        return { ...reply, items: records.map(rowFor), cut, count };
      }
      default:
        return assertNever(command);
    }
  }

  try {
    for (const command of commands) {
      if (command.kind === "write") {
        await write(command.id, command.body);
        trace.push({
          action: "Write",
          params: [command.id, command.body],
          state: { log: events.map(rowOf) },
        });
        continue;
      }
      const { path, request, action, params } = pageRequest(command, cursor);
      trace.push({
        action,
        params,
        state: { request, reply: await read(command, path) },
      });
    }
    return trace;
  } finally {
    await store.close();
  }
}
