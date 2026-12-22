import { UniquenessError } from "@nicia-ai/typegraph";
import { createLocalSqliteStore } from "@nicia-ai/typegraph/sqlite/local";
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { compareCodePoints } from "../../src/domain/compare.ts";
import {
  graph,
  NOT_SUPERSEDED,
  orderKey,
  type RevisionRow,
} from "../../src/graph.ts";
import { propertyRuns } from "./property-budget.ts";

const revision = (ordinal: number): RevisionRow => ({
  resourceId: "item",
  revision: `r${String(ordinal)}`,
  ordinal,
  origin: ordinal,
  supersededAt: NOT_SUPERSEDED,
  change: "created",
  representation: "{}",
  transaction: `transaction-${String(ordinal)}`,
  lastInTransaction: true,
  at: "2026-12-20T00:00:00.000Z",
  correlation: "{}",
});

describe("the persisted BDP graph", () => {
  it("refuses a second revision at one scope ordinal, which only unserialized writers produce", async () => {
    const store = await createLocalSqliteStore(graph, { fulltext: false });
    try {
      await store.nodes.BdpRevision.create(revision(1));
      const duplicate = await store.nodes.BdpRevision.create(revision(1)).then(
        () => undefined,
        (cause: unknown) => cause,
      );
      expect(duplicate).toBeInstanceOf(UniquenessError);
      await expect(
        store.nodes.BdpRevision.create(revision(2)),
      ).resolves.toMatchObject({ ordinal: 2 });
    } finally {
      await store.close();
    }
  });

  it("orders keys as unsigned UTF-8 bytes order the identifiers", () => {
    const text = fc.string({ unit: "grapheme", minLength: 1 });
    fc.assert(
      fc.property(text, text, (left, right) => {
        const bytes = Math.sign(
          Buffer.compare(Buffer.from(left), Buffer.from(right)),
        );
        const [a, b] = [orderKey(left), orderKey(right)];
        expect(
          a < b ? -1
          : a > b ? 1
          : 0,
        ).toBe(bytes);
        expect(Math.sign(compareCodePoints(left, right))).toBe(bytes);
      }),
      { numRuns: propertyRuns({ ci: 200, local: 500 }) },
    );
  });
});
