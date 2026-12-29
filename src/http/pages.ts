import { z } from "zod";

import {
  type Fault,
  type JsonValue,
  type PageLimit,
  PROTOCOL_VERSION,
} from "../contracts.ts";
import type { BeadSchema } from "../contracts/model.ts";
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
import { type Answer, callerOf, type Exchange } from "./exchange.ts";
import { negotiate, type PageFormat } from "./formats.ts";
import { selectList } from "./list.ts";
import { indexRows, indexTitle } from "./overview.ts";
import {
  beginning,
  type PagedRoute,
  type Position,
  positionSchema,
} from "./page-position.ts";
import { FORMAT_CONTROL, readQuery, windowOf } from "./query.ts";
import { encodeJson, serveTransient } from "./responses.ts";
import { continuationUrl } from "./route.ts";
import type { Snapshot } from "./snapshots.ts";

// Bounded delivery of an inventory or a Call: a page of items and the link to the next.
// A token holds the whole position, so a page survives a restart and reads the
// same again. It is not signed: it can ask for nothing its reader could not
// ask for directly, and the cursors and reply keys inside it are checked.

type At<R extends Position["read"]> = Extract<Position, { read: R }>;

const PAGE_FORMATS = ["page", "markdown"] as const;
const tokenSchema = z.strictObject({
  version: z.string(),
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

export type Paging = Readonly<{ format: PageFormat; size: PageLimit }>;

export async function startPages(
  exchange: Exchange,
  route: PagedRoute,
  { format, size }: Paging,
): Promise<Answer> {
  const position = beginning(exchange, route);
  return position.ok ?
      servePage(exchange, { position: position.value, size, format })
    : position;
}

export async function continuePages(
  exchange: Exchange,
  text: string,
): Promise<Answer> {
  const query = readQuery(exchange.query, []);
  if (!query.ok) return query;
  const token = parseJsonWith(
    Buffer.from(text, "base64url").toString("utf8"),
    tokenSchema,
  );
  if (!token.ok) return err({ code: "resource-not-found" });
  const { version, format: before, caller, position, size } = token.value;
  if (version !== PROTOCOL_VERSION) return EXPIRED;
  if (caller !== callerOf(exchange)) return err({ code: "forbidden" });
  const format = negotiate(
    exchange.preference,
    {
      formats: before === "page" ? PAGE_FORMATS : PAGE_FORMATS.toReversed(),
    },
    "continuation",
  );
  return format.ok ?
      servePage(exchange, {
        position,
        size,
        format: format.value === "page" ? "page" : "markdown",
      })
    : format;
}

export async function servePage(
  exchange: Exchange,
  input: Readonly<{ position: Position }> & Paging,
): Promise<Answer> {
  const { position, size } = input;
  const turn = await turnAt(exchange, position, size);
  return turn.ok ? ok(pageReply(exchange, turn.value, input)) : turn;
}

// The first page of a result nothing can read back, which is held for the rest
// when it does not fit.
export function serveSnapshot(
  exchange: Exchange,
  snapshot: Snapshot,
  paging: Paging,
): Answer {
  const turn = keptTurn(exchange, snapshot, paging.size);
  return turn.ok ? ok(pageReply(exchange, turn.value, paging)) : turn;
}

function pageReply(
  exchange: Exchange,
  turn: Turn,
  { size, format }: Paging,
): Response {
  const { items, title, rows } = turn;
  const next =
    turn.next === undefined ?
      undefined
    : linkTo(exchange, { size, format, position: turn.next });
  const page = { items, ...(next === undefined ? {} : { next }) };
  if (format === "page")
    return serveTransient({ format, text: encodeJson(page) });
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
  return serveTransient({
    format,
    text: withFrontMatter(page, parts.join("\n")),
  });
}

function linkTo(
  exchange: Exchange,
  input: Readonly<{ position: Position }> & Paging,
): string {
  const caller = callerOf(exchange);
  const token = {
    version: PROTOCOL_VERSION,
    size: input.size,
    format: input.format,
    position: input.position,
    ...(caller === undefined ? {} : { caller }),
  } satisfies z.input<typeof tokenSchema>;
  const url = continuationUrl(
    exchange.scope.base,
    "pages",
    Buffer.from(JSON.stringify(token)).toString("base64url"),
  );
  const { named } = exchange.preference;
  if (named?.by === "url") url.searchParams.set(FORMAT_CONTROL, named.format);
  return url.href;
}

function turnAt(
  exchange: Exchange,
  position: Position,
  size: PageLimit,
): Promise<Result<Turn, Fault>> {
  switch (position.read) {
    case "list":
      return listTurn(exchange, position, size);
    case "index":
      return Promise.resolve(indexTurn(exchange, position, size));
    case "call":
      return callTurn(exchange, position, size);
    case "snapshot": {
      const { id, offset } = position;
      const snapshot = exchange.scope.snapshots.find(id);
      return Promise.resolve(
        snapshot === undefined ? EXPIRED : (
          keptTurn(exchange, snapshot, size, { id, offset })
        ),
      );
    }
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

// A scope that can read its past selects the whole list again at the moment the
// first page did, so nothing is held for the reader.
async function listTurn(
  exchange: Exchange,
  position: At<"list">,
  size: PageLimit,
): Promise<Result<Turn, Fault>> {
  const { request, at, offset } = position;
  const found = await selectList(exchange, request, at);
  if (!found.ok) return found;
  const { items, at: moment } = found.value;
  const title = "Resources";
  if (moment === undefined)
    return keptTurn(
      exchange,
      {
        title,
        element: REPRESENTATION,
        items: items.map((item) => toJson(item) ?? null),
      },
      size,
    );
  const end = offset + size;
  return ok(
    turnOf(exchange, title, items.slice(offset, end), {
      element: REPRESENTATION,
      next:
        end < items.length ?
          { read: "list", request, at: moment, offset: end }
        : undefined,
    }),
  );
}

function keptTurn(
  exchange: Exchange,
  snapshot: Snapshot,
  size: PageLimit,
  from?: Readonly<{ id: string; offset: number }>,
): Result<Turn, Fault> {
  const { title, element, items } = snapshot;
  const offset = from?.offset ?? 0;
  const end = offset + size;
  const turn = (next?: Position): Result<Turn, Fault> =>
    ok(turnOf(exchange, title, items.slice(offset, end), { element, next }));
  if (end >= items.length) return turn();
  const id =
    from === undefined ? exchange.scope.snapshots.keep(snapshot) : ok(from.id);
  return id.ok ? turn({ read: "snapshot", id: id.value, offset: end }) : id;
}

function indexTurn(
  { scope }: Exchange,
  { index, catalog, offset }: At<"index">,
  size: PageLimit,
): Result<Turn, Fault> {
  if (catalog !== scope.store.catalog.digest) return EXPIRED;
  const members = membersOf(scope, index);
  const end = offset + size;
  const items = members.slice(offset, end);
  return ok({
    items: items.map((item) => toJson(item) ?? null),
    title: indexTitle(index),
    rows: indexRows(index, { members: items, base: scope.base.href }),
    next:
      end < members.length ?
        { read: "index", index, catalog, offset: end }
      : undefined,
  });
}

export const CALL_TITLE = "Results";

async function callTurn(
  exchange: Exchange,
  position: At<"call">,
  size: PageLimit,
): Promise<Result<Turn, Fault>> {
  const { key, fingerprint, offset } = position;
  const { store } = exchange.scope;
  const saved = await store.call?.saved?.({ key, fingerprint });
  if (saved === undefined) return EXPIRED;
  if (!saved.ok) return saved;
  const { reply, contract } = saved.value;
  if (reply.outcome.kind !== "success") return EXPIRED;
  const values = z.array(z.json()).parse(reply.outcome.value);
  const end = offset + size;
  return ok(
    turnOf(exchange, CALL_TITLE, values.slice(offset, end), {
      element: elementOf(store.catalog, successSchema(contract)),
      next: end < values.length ? { ...position, offset: end } : undefined,
    }),
  );
}
