import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { HTTP_STATUS, resourceSchema } from "../../src/contracts.ts";
import { AppError } from "../../src/errors.ts";
import { parseJsonWith } from "../../src/parsing.ts";
import type { BdpStore } from "../../src/store.ts";
import { bodyOf as value, pageSchema as page } from "./conformance-wire.ts";
import { SCOPE_URL as baseUrl, type Send, serve } from "./http-fixture.ts";
import { propertyRuns } from "./property-budget.ts";
import { limitOf, storageEngines, withStore } from "./storage-engines.ts";

const FAULT_STATUS = {
  internal: HTTP_STATUS.INTERNAL_SERVER_ERROR,
  upstream: HTTP_STATUS.BAD_GATEWAY,
} as const;

// The store's scope served under a list cap of `maxListLimit`.
const servedUnder = async (
  service: Partial<BdpStore> & Pick<BdpStore, "get">,
  maxListLimit: number,
): Promise<Send> =>
  (await serve({ service, maxListLimit: limitOf(maxListLimit) })).send;

describe("BDP wire number tokens", () => {
  it("preserves the value of accepted decimal wire tokens", () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 1n, max: 2n ** 100n }),
        fc.integer({ min: 0, max: 5 }),
        (whole, zeroes) => {
          const raw =
            whole.toString() + "0".repeat(zeroes) + "e-" + String(zeroes);
          const result = parseJsonWith(raw, z.number());
          // Check the decimal that would leave the provider using integer arithmetic.
          const [significand = "", exp] = String(Number(raw))
            .toLowerCase()
            .split("e");
          const [units = "", fraction = ""] = significand.split(".");
          const exponent = Number(exp ?? 0) - fraction.length;
          const retained =
            BigInt(units + fraction) * 10n ** BigInt(Math.max(0, exponent)) ===
            whole * 10n ** BigInt(Math.max(0, -exponent));
          expect(result.ok).toBe(retained);
        },
      ),
      { numRuns: propertyRuns({ ci: 100, local: 150 }) },
    );
    for (const equivalent of ["1.00", "1e-0", "100.000e-2", "0.10e1"]) {
      expect(parseJsonWith(equivalent, z.number())).toEqual({
        ok: true,
        value: 1,
      });
    }
  });
});

// What a shared conformance case cannot reach: the same store served under a
// changed configuration, and a store that has closed.
describe.each(storageEngines)("TypeGraph $name BDP wire", (engine) => {
  it("honors the advertised list cap when a limit is omitted or exceeds it", async () => {
    await withStore(engine.open(), async (service) => {
      const send = await servedUnder(service, 1);
      for (const name of ["one", "two"])
        await send(name, { method: "PUT", body: '{"type":"note","body":1}' });
      for (const path of ["-/list", "-/list?limit=5"]) {
        const first = await value(await send(path), page);
        expect({
          path,
          items: first.items.length,
          more: first.cursor !== undefined,
        }).toStrictEqual({ path, items: 1, more: true });
      }
    });
  });
  it("includes readable intrinsics in inventory and immutable history", async () => {
    await withStore(engine.open(), async (service) => {
      const first = await servedUnder(service, 2);
      const old = await value(await first("sys/capabilities"), resourceSchema);
      const inventory = await value(await first("-/list"), page);
      expect(inventory.items.map((item) => item.id.id)).toEqual([
        "sys/capabilities",
        "sys/changes",
      ]);
      expect(inventory.items[1]?.body).toMatchObject({
        direction: "source",
        memberName: "sys/changes",
        pullSchema: {
          kind: "json-type",
          jsonSchema: { kind: "url", url: baseUrl + "bdp/openapi" },
          id: "#/components/schemas/ChangeEvent",
        },
      });
      const newer = await servedUnder(service, 3);
      expect(
        (await value(await newer("sys/capabilities"), resourceSchema)).id.rev,
      ).not.toBe(old.id.rev);
      const pin = await value(
        await newer("sys/capabilities?revision=" + String(old.id.rev)),
        resourceSchema,
      );
      expect(pin).toEqual(old);
      const history = await value(
        await newer("sys/capabilities/-/revisions"),
        page,
      );
      expect(history.items).toHaveLength(2);
      expect(history.items[0]).toEqual(old);
      // A capability can disappear while clients still hold a channel revision.
      const { pull: _removed, ...remaining } = service;
      const { send: withoutFeed } = await serve({ service: remaining });
      const formerChannel = inventory.items[1];
      const archived = await withoutFeed(
        "sys/changes?revision=" + String(formerChannel?.id.rev),
      );
      expect(await value(archived, resourceSchema)).toEqual(formerChannel);
      const priorChannel = await withoutFeed("sys/changes/-/revisions");
      expect((await value(priorChannel, page)).items).toContainEqual(
        formerChannel,
      );
    });
  });
  it("answers a closed store with a reported fault of the engine's kind", async () => {
    const service = await engine.open();
    const { send, faults } = await serve({
      service,
      mintCause: () => "closed-store",
    });
    await service.close();
    const response = await send("item");
    expect(response.status).toBe(FAULT_STATUS[engine.faultKind]);
    expect(faults).toHaveLength(1);
    expect(faults[0]).toMatchObject({ cause: "closed-store" });
    expect(faults[0]?.error).toBeInstanceOf(AppError);
    expect(faults[0]?.error).toMatchObject({ kind: engine.faultKind });
  });
});
