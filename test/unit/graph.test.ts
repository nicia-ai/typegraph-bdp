import { UniquenessError } from "@nicia-ai/typegraph";
import { createLocalSqliteStore } from "@nicia-ai/typegraph/sqlite/local";
import { describe, expect, it } from "vitest";

import { graph } from "../../src/graph.ts";

const revision = (ordinal: number) =>
  ({
    resourceId: "item",
    ordinal,
    representation: "{}",
    transaction: `transaction-${String(ordinal)}`,
  }) as const;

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

  it("refuses two intrinsic revisions of one resource at one ordinal while letting resources share it", async () => {
    const store = await createLocalSqliteStore(graph, { fulltext: false });
    const intrinsic = (resourceId: string) =>
      ({
        resourceId,
        ordinal: 1,
        representation: "{}",
        descriptorRevision: "descriptor",
      }) as const;
    try {
      await store.nodes.BdpIntrinsicRevision.create(intrinsic("sys/a"));
      await store.nodes.BdpIntrinsicRevision.create(intrinsic("sys/b"));
      await expect(
        store.nodes.BdpIntrinsicRevision.create(intrinsic("sys/a")),
      ).rejects.toBeInstanceOf(UniquenessError);
    } finally {
      await store.close();
    }
  });
});
