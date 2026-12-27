import { assertNever } from "../result.ts";
import type { BdpStore } from "../store.ts";
import { serveChanges } from "./changes.ts";
import { serveIndex } from "./discovery.ts";
import type { Answer, Exchange } from "./exchange.ts";
import { collectionDelivery, type CollectionOffers } from "./formats.ts";
import { startPages } from "./pages.ts";
import { PAGE_SIZE_CONTROL, takeControl } from "./query.ts";
import { serveList, serveRevisions, unsupported } from "./reads.ts";
import type { Route } from "./route.ts";
import { serveExport } from "./transfer.ts";

// Every read that delivers a sequence, whole or in pages.

type Collection = Extract<
  Route,
  Readonly<{
    kind: "list" | "types" | "operations" | "changes" | "export" | "revisions";
  }>
>;

const INVENTORY = ["markdown", "json", "jsonl", "page"] as const;
// What has no page is continued by its own `after`.
const DELIVERIES = {
  types: { formats: INVENTORY, markdown: "whole" },
  operations: { formats: INVENTORY, markdown: "whole" },
  list: { formats: INVENTORY, markdown: "paged" },
  revisions: { formats: ["json", "jsonl"] },
  changes: { formats: ["jsonl", "sse"] },
  export: { formats: ["jsonl"] },
} as const satisfies Readonly<Record<Collection["kind"], CollectionOffers>>;

function offers(store: BdpStore, kind: Collection["kind"]): boolean {
  switch (kind) {
    case "types":
    case "operations":
    case "list":
      return true;
    case "revisions":
    case "changes":
    case "export":
      return store[kind] !== undefined;
    default:
      return assertNever(kind);
  }
}

export async function serveCollection(
  asked: Exchange,
  route: Collection,
): Promise<Answer> {
  if (!offers(asked.scope.store, route.kind)) return unsupported(route.kind);
  const size = takeControl(asked.query, PAGE_SIZE_CONTROL);
  if (!size.ok) return size;
  const exchange: Exchange = { ...asked, query: size.value.rest };
  const delivery = collectionDelivery(asked.preference, {
    ...DELIVERIES[route.kind],
    size: size.value.value,
  });
  if (!delivery.ok) return delivery;
  const { value: wanted } = delivery;
  const { format } = wanted;
  switch (route.kind) {
    case "types":
    case "operations":
      return wanted.kind === "paged" ?
          startPages(exchange, route, wanted)
        : serveIndex(exchange, { index: route.kind, format });
    case "list":
      return wanted.kind === "paged" ?
          startPages(exchange, route, wanted)
        : serveList(exchange, format);
    case "revisions":
      return serveRevisions(exchange, { id: route.id, format });
    case "changes":
      return serveChanges(exchange, format);
    case "export":
      return serveExport(exchange);
    default:
      return assertNever(route);
  }
}
