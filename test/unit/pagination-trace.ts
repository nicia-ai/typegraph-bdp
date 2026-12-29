import type { Observation } from "everystate";
import { expect } from "vitest";
import { z } from "zod";

import { isLive, type Resource, resourceSchema } from "../../src/contracts.ts";
import { problemSchema, replySchema } from "../../src/contracts/calls.ts";
import {
  type ChangeEvent,
  changeEventSchema,
  exportEndSchema,
  exportOpeningSchema,
} from "../../src/contracts/transfer.ts";
import { createBdpHandler } from "../../src/http/handler.ts";
import { assertNever, requireDefined } from "../../src/result.ts";
import { bodyOf, jsonRequest, linesOf, nextOf } from "./http-fixture.ts";
import type { StorageEngine } from "./storage-engines.ts";
import { expectExtends } from "./tla-model.ts";

type TraceId = "a" | "b" | "c";
type Body = 0 | 1 | 2;
type Row = Readonly<{ kind: string; id: string; body: Body; at: number }>;

// `resume` continues with the cursor the last part any read left open gave,
// whatever read asks. `follow` follows its link, when it was one.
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
  | Readonly<{ kind: "list"; limit: number }>
  | Readonly<{ kind: "follow" }>
  | Readonly<{ kind: "changes"; after: number; limit: number }>;
export type PageCommand =
  PageRead | Readonly<{ kind: "write"; id: TraceId; body: Body }>;

const baseUrl = "https://pagination.example.test/scope/";
const traceType = "pagination-trace";
const bodySchema = z.object({ state: z.union([z.literal(1), z.literal(2)]) });
const blankRequest = { read: "", of: "", limit: 0, resume: false, after: 0 };
const blankReply = { code: "", items: [], next: false, cut: 0, count: 0 };

function bodyIn(resource: Resource): Body {
  expect(resource.type).toBe(traceType);
  return isLive(resource) ? bodySchema.parse(resource.body).state : 0;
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
  params?: unknown[];
  request: Readonly<typeof blankRequest>;
  path: string;
}>;

// What the last part of any read left to continue with.
type Continuation =
  | Readonly<{ kind: "cursor"; after: string }>
  | Readonly<{ kind: "link"; url: string; limit: number }>;

function pageRequest(
  command: PageRead,
  held: Readonly<{ last: Continuation | undefined; epoch: string }>,
): PageRequest | undefined {
  const { last, epoch } = held;
  if (command.kind === "follow")
    return last?.kind === "link" ?
        {
          action: "Follow",
          request: {
            ...blankRequest,
            read: "list",
            limit: last.limit,
            resume: true,
          },
          path: last.url,
        }
      : undefined;
  const { kind: read, limit } = command;
  const request = { ...blankRequest, read, limit };
  const address = (path: string, query: Readonly<Record<string, string>>) =>
    `${path}?${new URLSearchParams(query).toString()}`;
  switch (command.kind) {
    case "list":
      return {
        action: "List",
        params: [limit],
        request,
        path: address("-/list", {
          "bdp-page-size": String(limit),
          "bdp-format": "page",
        }),
      };
    case "changes": {
      const { after } = command;
      return {
        action: "Changes",
        params: [after, limit],
        request: { ...request, after },
        path: address("-/changes", {
          epoch,
          after: String(after),
          limit: String(limit),
        }),
      };
    }
    case "revisions":
    case "export": {
      const { resume = false } = command;
      const of = command.kind === "export" ? command.file : command.id;
      return {
        action: command.kind === "export" ? "Export" : "Revisions",
        params: [of, limit, resume],
        request: { ...request, of, resume },
        path: address(
          command.kind === "export" ? "-/export" : `${of}/-/revisions`,
          {
            limit: String(limit),
            ...(resume ?
              { after: last?.kind === "cursor" ? last.after : "missing-cursor" }
            : {}),
            ...(of === "history" ? { history: "true" } : {}),
          },
        ),
      };
    }
    default:
      return assertNever(command);
  }
}

const pageSchema = z.strictObject({
  items: z.array(resourceSchema),
  next: z.string().optional(),
});

const fileLine = z.union([
  exportOpeningSchema,
  exportEndSchema,
  resourceSchema,
]);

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
    if (line.kind !== "export-end") {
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
  let last: Continuation | undefined;
  const epoch = requireDefined(
    (await send("-/changes")).headers.get("bdp-change-epoch") ?? undefined,
    "The log names no epoch",
  );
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
              body: { kind: "replace", value: { state: body } },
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

  async function read({ request, path }: PageRequest): Promise<object> {
    const response = await send(path);
    if (!response.ok) {
      const { code, status } = await bodyOf(response, problemSchema);
      expect(status).toBe(response.status);
      expect(response.headers.has("link")).toBe(false);
      return { ...blankReply, code };
    }
    const reply = { ...blankReply, code: "ok" };
    if (request.read === "changes") {
      const items = await linesOf(response, changeEventSchema);
      for (const item of items) expect(item).toEqual(events[item.ordinal - 1]);
      return { ...reply, items: items.map(rowOf) };
    }
    if (request.read === "list") {
      const { items, next: url } = await bodyOf(response, pageSchema);
      if (url !== undefined) last = { kind: "link", url, limit: request.limit };
      return {
        ...reply,
        next: url !== undefined,
        items: items.map(rowFor),
      };
    }
    const next = nextOf(response);
    if (next !== undefined)
      last = {
        kind: "cursor",
        after: requireDefined(
          new URL(next).searchParams.get("after") ?? undefined,
          "The link holds no cursor",
        ),
      };
    if (request.read === "revisions") {
      const items = await bodyOf(response, z.array(resourceSchema));
      return { ...reply, next: next !== undefined, items: items.map(rowFor) };
    }
    const { records, cut, count } = await readSegment(response);
    return {
      ...reply,
      next: next !== undefined,
      items: records.map(rowFor),
      cut,
      count,
    };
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
      const asked = pageRequest(command, { last, epoch });
      if (asked === undefined) continue;
      const { request, path: _path, ...step } = asked;
      trace.push({ ...step, state: { request, reply: await read(asked) } });
    }
    return trace;
  } finally {
    await store.close();
  }
}
