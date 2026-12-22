import { createHash } from "node:crypto";

import { z } from "zod";

import { type Fault, type JsonValue, LIMITS } from "../contracts.ts";
import type { BeadSchema } from "../contracts/model.ts";
import { changeEventSchema } from "../contracts/transfer.ts";
import { toJson } from "../domain/json.ts";
import { markdownLink, withFrontMatter } from "../domain/markdown.ts";
import {
  elementOf,
  presentRows,
  REPRESENTATION,
} from "../domain/presentation.ts";
import { successSchema } from "../engine/call.ts";
import { parseJsonWith } from "../parsing.ts";
import { assertNever, err, ok, type Result } from "../result.ts";
import { membersOf } from "./discovery.ts";
import type { Answer, Exchange } from "./exchange.ts";
import { negotiate } from "./formats.ts";
import { indexRows, indexTitle } from "./overview.ts";
import {
  beginning,
  type PagedRoute,
  type Position,
  positionSchema,
} from "./page-position.ts";
import { compilePredicates, scan } from "./predicates.ts";
import { readPageSize, readQuery, windowOf } from "./query.ts";
import { encodeJson, serveTransient } from "./responses.ts";
import { pageUrl } from "./route.ts";
import { endOf, openingOf } from "./transfer.ts";

// Bounded delivery of any sequence: a page of items and the link to the next.
// A token holds the whole position, so a page survives a restart and reads the
// same again. It is not signed: it can ask for nothing its reader could not
// ask for directly, and the cursors and reply keys inside it are checked.

export const PAGE_FORMATS = ["json", "markdown"] as const;
type PageFormat = (typeof PAGE_FORMATS)[number];

type At<R extends Position["read"]> = Extract<Position, { read: R }>;

const tokenSchema = z.strictObject({
  size: z.int().positive().transform(windowOf),
  // What the page before was read as, which its successor offers first.
  format: z.enum(PAGE_FORMATS),
  caller: z.string().optional(),
  position: positionSchema,
});

type Turn = Readonly<{
  items: ReadonlyArray<JsonValue>;
  next?: Position | undefined;
  title: string;
  rows: string;
}>;

const EXPIRED = err<Fault>({ code: "cursor-expired" });
// How much of a scope one page of a narrowed List reads looking for matches.
const SCAN_WINDOWS = 10;

export async function startPages(
  exchange: Exchange,
  route: PagedRoute,
): Promise<Answer> {
  const begun = beginning(exchange, route);
  if (!begun.ok) return begun;
  const { position, pageSize } = begun.value;
  const size = readPageSize(pageSize);
  if (!size.ok) return size;
  const format = negotiate(exchange.request, ["markdown", "json"]);
  if (!format.ok) return format;
  return servePage(exchange, {
    position,
    size: size.value ?? LIMITS.pageDefault,
    format: format.value === "json" ? "json" : "markdown",
  });
}

export async function continuePages(
  exchange: Exchange,
  text: string,
): Promise<Answer> {
  const query = readQuery(exchange.url, []);
  if (!query.ok) return query;
  const token = parseJsonWith(
    Buffer.from(text, "base64url").toString("utf8"),
    tokenSchema,
  );
  if (!token.ok) return EXPIRED;
  const { format: before, caller, position, size } = token.value;
  if (caller !== callerOf(exchange)) return err({ code: "forbidden" });
  const format = negotiate(
    exchange.request,
    before === "json" ? ["json", "markdown"] : ["markdown", "json"],
  );
  if (!format.ok) return format;
  return servePage(exchange, {
    position,
    size,
    format: format.value === "json" ? "json" : "markdown",
  });
}

// Whom a scope that authorizes admitted, without holding the credential.
function callerOf({ scope, request }: Exchange): string | undefined {
  const credential = request.headers.get("authorization");
  return scope.authorize === undefined || credential === null ?
      undefined
    : createHash("sha256").update(credential).digest("base64url");
}

export async function servePage(
  exchange: Exchange,
  input: Readonly<{ position: Position; size: number; format: PageFormat }>,
): Promise<Answer> {
  const { position, size, format } = input;
  const turn = await turnAt(exchange, position, size);
  if (!turn.ok) return turn;
  const { items, title, rows } = turn.value;
  const next =
    turn.value.next === undefined ?
      undefined
    : linkTo(exchange, { size, format, position: turn.value.next });
  const page = { items, ...(next === undefined ? {} : { next }) };
  if (format === "json")
    return ok(serveTransient({ format, text: encodeJson(page) }));
  const parts = [
    `# ${title}\n`,
    ...(rows === "" ? [] : [rows]),
    ...(rows === "" && next !== undefined ?
      ["No matches on this page.\n"]
    : []),
    next === undefined ? "End of results.\n" : (
      `${markdownLink("Next page", next)}\n`
    ),
  ];
  return ok(
    serveTransient({ format, text: withFrontMatter(page, parts.join("\n")) }),
  );
}

function linkTo(
  exchange: Exchange,
  input: Readonly<{ size: number; format: PageFormat; position: Position }>,
): string {
  const caller = callerOf(exchange);
  const token = {
    ...input,
    ...(caller === undefined ? {} : { caller }),
  } satisfies z.input<typeof tokenSchema>;
  const url = pageUrl(
    exchange.scope.base,
    Buffer.from(JSON.stringify(token)).toString("base64url"),
  );
  if (exchange.format !== undefined)
    url.searchParams.set("format", exchange.format);
  return url.href;
}

function turnAt(
  exchange: Exchange,
  position: Position,
  size: number,
): Promise<Result<Turn, Fault>> {
  switch (position.read) {
    case "list":
      return listTurn(exchange, position, size);
    case "index":
      return Promise.resolve(indexTurn(exchange, position, size));
    case "revisions":
      return revisionsTurn(exchange, position, size);
    case "changes":
      return changesTurn(exchange, position, size);
    case "export":
      return exportTurn(exchange, position, size);
    case "export-end":
      return Promise.resolve(
        ok(turnOf(exchange, "Export", [endOf(position.count)])),
      );
    case "call":
      return callTurn(exchange, position, size);
    default:
      return assertNever(position);
  }
}

const ANY: BeadSchema = { kind: "any" };

function turnOf(
  { scope }: Exchange,
  title: string,
  values: ReadonlyArray<unknown>,
  options: Readonly<{ next?: Position | undefined; element?: BeadSchema }> = {},
): Turn {
  const { next, element = ANY } = options;
  const items = values.map((value) => toJson(value) ?? null);
  const scene = { catalog: scope.store.catalog, base: scope.base.href };
  return { items, next, title, rows: presentRows(scene, element, items) };
}

// The items left to deliver after `delivered` more, or nothing to follow.
const leaving = (
  asked: number | undefined,
  delivered: number,
): Readonly<{ done: boolean; remaining?: number }> =>
  asked === undefined ? { done: false }
  : asked > delivered ? { done: false, remaining: asked - delivered }
  : { done: true };

async function listTurn(
  exchange: Exchange,
  position: At<"list">,
  size: number,
): Promise<Result<Turn, Fault>> {
  const { catalog, list } = exchange.scope.store;
  if (list === undefined) return EXPIRED;
  const { predicates, remaining: asked = size, after } = position;
  const test = compilePredicates(catalog, predicates);
  if (!test.ok) return test;
  const { items, resume } = await scan({
    list,
    test: test.value,
    after,
    want: Math.min(size, asked),
    windows: SCAN_WINDOWS,
  });
  const { done, ...left } = leaving(position.remaining, items.length);
  return ok(
    turnOf(exchange, "Resources", items, {
      element: REPRESENTATION,
      next:
        done || resume === undefined ?
          undefined
        : { read: "list", predicates, after: resume, ...left },
    }),
  );
}

// An installation that dropped the last member read has nothing to resume.
function indexTurn(
  { scope }: Exchange,
  { index, after }: At<"index">,
  size: number,
): Result<Turn, Fault> {
  const members = membersOf(scope, index);
  const start =
    after === undefined ? 0 : (
      members.findIndex(({ id }) => id.id === after) + 1
    );
  if (after !== undefined && start === 0) return EXPIRED;
  const items = members.slice(start, start + size);
  const last = items.at(-1);
  return ok({
    items: items.map((item) => toJson(item) ?? null),
    title: indexTitle(index),
    rows: indexRows(index, { members: items, base: scope.base.href }),
    next:
      last === undefined || start + size >= members.length ?
        undefined
      : { read: "index", index, after: last.id.id },
  });
}

async function revisionsTurn(
  exchange: Exchange,
  position: At<"revisions">,
  size: number,
): Promise<Result<Turn, Fault>> {
  const { revisions } = exchange.scope.store;
  if (revisions === undefined) return EXPIRED;
  const { id, after, remaining: asked = size } = position;
  const page = await revisions({
    id,
    limit: windowOf(Math.min(size, asked)),
    ...(after === undefined ? {} : { after }),
  });
  if (!page.ok) return page;
  const { items, cursor } = page.value;
  const { done, ...left } = leaving(position.remaining, items.length);
  return ok(
    turnOf(exchange, "Revisions", items, {
      element: REPRESENTATION,
      next:
        done || cursor === undefined ?
          undefined
        : { read: "revisions", id, after: cursor, ...left },
    }),
  );
}

// The walk ends at the head its first page saw, so it is finite.
async function changesTurn(
  exchange: Exchange,
  position: At<"changes">,
  size: number,
): Promise<Result<Turn, Fault>> {
  const { changes } = exchange.scope.store;
  if (changes === undefined) return EXPIRED;
  const { after, through, remaining: asked = size } = position;
  const { items, head } = await changes.read({
    after,
    limit: windowOf(Math.min(size, asked)),
    ...(through === undefined ? {} : { through }),
  });
  const last = items.at(-1)?.ordinal ?? head;
  const { done, ...left } = leaving(position.remaining, items.length);
  return ok(
    turnOf(
      exchange,
      "Changes",
      items.map((event) => changeEventSchema.parse(event)),
      {
        next:
          done || last >= head ?
            undefined
          : { read: "changes", after: last, through: head, ...left },
      },
    ),
  );
}

// The items are the file's own records in order, its first and last included.
// The opening is a page to itself, since it fixes the cut the rest resume at.
async function exportTurn(
  exchange: Exchange,
  { history, after }: At<"export">,
  size: number,
): Promise<Result<Turn, Fault>> {
  const { store, base } = exchange.scope;
  if (store.export === undefined) return EXPIRED;
  const opened = await store.export({
    history,
    limit: size,
    ...(after === undefined ? {} : { after }),
  });
  if (!opened.ok) return opened;
  const segment = opened.value;
  const items: unknown[] = [...openingOf(segment, base, history)];
  if (items.length === 0)
    for await (const records of segment.records) items.push(...records);
  const closing = segment.closing();
  if ("next" in closing)
    return ok(
      turnOf(exchange, "Export", items, {
        next: { read: "export", history, after: closing.next },
      }),
    );
  return ok(
    items.length < size ?
      turnOf(exchange, "Export", [...items, endOf(closing.count)])
    : turnOf(exchange, "Export", items, {
        next: { read: "export-end", count: closing.count },
      }),
  );
}

// A Call ran once, under the key its reply is saved by.
async function callTurn(
  exchange: Exchange,
  position: At<"call">,
  size: number,
): Promise<Result<Turn, Fault>> {
  const { key, fingerprint, offset } = position;
  const saved = await exchange.scope.store.call?.saved?.({ key, fingerprint });
  if (saved === undefined) return EXPIRED;
  if (!saved.ok) return saved;
  const { reply, contract } = saved.value;
  if (reply.outcome.kind !== "success") return EXPIRED;
  const values = z.array(z.json()).parse(reply.outcome.value);
  const end = offset + size;
  return ok(
    turnOf(exchange, "Results", values.slice(offset, end), {
      element: elementOf(successSchema(contract)),
      next: end < values.length ? { ...position, offset: end } : undefined,
    }),
  );
}
