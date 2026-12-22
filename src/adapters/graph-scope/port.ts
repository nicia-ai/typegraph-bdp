import type { GraphDef, Store } from "@nicia-ai/typegraph";

import { replayNodes } from "../../graph.ts";
import type { ReplayTransaction } from "../../replay-log.ts";

// What a scope asks of the store it serves. A typed store of any graph offers
// all of it under these names.

export type NodeRef = Readonly<{ kind: string; id: string }>;
export type Props = Readonly<Record<string, unknown>>;

type Collection = Readonly<{
  getById: (
    id: string,
    options?: Readonly<{ temporalMode: "includeTombstones" }>,
  ) => Promise<unknown>;
  // A property given as undefined is removed.
  update: (id: string, props: Props) => Promise<unknown>;
  delete: (id: string) => Promise<void>;
}>;
type NodeCollection = Collection &
  Readonly<{
    create: (
      props: Props,
      options: Readonly<{ id: string }>,
    ) => Promise<unknown>;
  }>;
type EdgeCollection = Collection &
  Readonly<{
    create: (
      from: NodeRef,
      to: NodeRef,
      props: Props,
      options: Readonly<{ id: string }>,
    ) => Promise<unknown>;
    findFrom: (from: NodeRef) => Promise<ReadonlyArray<unknown>>;
    findTo: (to: NodeRef) => Promise<ReadonlyArray<unknown>>;
  }>;

export type GraphTransaction = Readonly<{
  query: Store<GraphDef>["query"];
  nodes: object;
  getNodeCollection: (kind: string) => NodeCollection | undefined;
  getEdgeCollection: (kind: string) => EdgeCollection | undefined;
}>;

export type TransactionOptions = Readonly<{
  accessMode: "read_only" | "read_write";
  isolationLevel: "repeatable_read" | "serializable";
}>;

export type GraphStore = Readonly<{
  graph: GraphDef;
  transaction: <T>(
    run: (tx: GraphTransaction) => Promise<T>,
    options: TransactionOptions,
  ) => Promise<T>;
}>;

// Only asked of a graph whose definition holds the two replay kinds.
export const isReplayTransaction = (
  tx: GraphTransaction | (GraphTransaction & ReplayTransaction),
): tx is GraphTransaction & ReplayTransaction =>
  Object.keys(replayNodes).every(
    (kind) => tx.getNodeCollection(kind) !== undefined,
  );
