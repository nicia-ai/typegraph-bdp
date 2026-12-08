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
import { bodyOf, pageOf } from "./conformance-wire.ts";
import type { StorageEngine } from "./storage-engines.ts";
import { expectExtends } from "./tla-model.ts";

export const listCap = 1;
type TraceId = "a" | "b";
type Selection = "all" | "one" | "two";
type Body = 0 | 1 | 2;
type Stream = "list" | "revisions" | "changes";
type Row = Readonly<{ id: string; at: number; body: Body }>;
type ReadControls = Readonly<{ cap: number; resume?: boolean }>;
export type PageRead =
  | (ReadControls & Readonly<{ kind: "list"; selection: Selection }>)
  | (ReadControls & Readonly<{ kind: "revisions"; id: TraceId }>)
  | (ReadControls & Readonly<{ kind: "changes"; from?: number }>);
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
const changePage = pageOf(changeEventSchema);
const blankReply = {
  code: "",
  status: 0,
  items: [],
  head: false,
  cursor: false,
};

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

function pageRequest(
  command: PageRead,
  cursor: string | undefined,
): Readonly<{
  action: string;
  params: unknown[];
  request: {
    stream: Stream;
    selection: string;
    cap: number;
    resume: boolean;
    from: number;
  };
  path: string;
}> {
  const { kind, cap, resume = false } = command;
  const query = new URLSearchParams({ limit: String(cap) });
  if (resume) query.set("after", cursor ?? "missing-cursor");
  switch (kind) {
    case "list":
      query.set("where", JSON.stringify(filter(command.selection)));
      return {
        action: "List",
        params: [command.selection, cap, resume],
        request: {
          stream: kind,
          selection: command.selection,
          cap,
          resume,
          from: 0,
        },
        path: `-/list?${query.toString()}`,
      };
    case "revisions":
      return {
        action: "Revisions",
        params: [command.id, cap, resume],
        request: { stream: kind, selection: command.id, cap, resume, from: 0 },
        path: `${command.id}/-/revisions?${query.toString()}`,
      };
    case "changes": {
      if (command.from !== undefined) query.set("from", String(command.from));
      const from = command.from ?? 0;
      return {
        action: "Pull",
        params: [cap, resume, from],
        request: { stream: kind, selection: "", cap, resume, from },
        path: `sys/changes/-/pull?${query.toString()}`,
      };
    }
  }
}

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
        const page = await bodyOf(
          await send("sys/changes/-/pull?limit=20"),
          changePage,
        );
        expect(page.head).toBe(true);
        expectExtends(changes, page.items, "Changefeed");
        expect(page.items).toHaveLength(changes.length + 1);
        const last = requireDefined(
          page.items.at(-1),
          "Write missing from changefeed",
        );
        expect(last.subject).toMatchObject({ id: command.id, rev: ref.rev });
        expect(last.transaction).toBe(reply.headers.get("BDP-Transaction"));
        expect(last.ordinal).toBe(page.items.length);
        changes = page.items;
        trace.push({
          action: "Write",
          params: [command.id, command.body],
          state: { log: changes.map(changeRow) },
        });
        continue;
      }

      const { action, params, request, path } = pageRequest(command, cursor);
      const response = await send(path);
      if (!response.ok) {
        const problem = await bodyOf(response, problemSchema);
        expect(problem.status).toBe(response.status);
        trace.push({
          action,
          params,
          state: { request, reply: { ...blankReply, ...problem } },
        });
        continue;
      }
      let items;
      let page;
      if (command.kind === "changes") {
        page = await bodyOf(response, changePage);
        items = page.items.map(changeRow);
        for (const event of page.items)
          expect(event).toEqual(changes[event.ordinal - 1]);
      } else {
        page = await bodyOf(response, resourcePage);
        items = page.items.map(readRow);
      }
      if (page.cursor !== undefined) cursor = page.cursor;
      trace.push({
        action,
        params,
        state: {
          request,
          reply: {
            code: "ok",
            status: response.status,
            items,
            head: page.head,
            cursor: page.cursor !== undefined,
          },
        },
      });
    }
    return trace;
  } finally {
    await store.close();
  }
}
