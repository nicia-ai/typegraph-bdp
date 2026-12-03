import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { HTTP_STATUS, resourceSchema } from "../../src/contracts.ts";
import { AppError, type FaultReport } from "../../src/errors.ts";
import { createBdpHandler } from "../../src/http/handler.ts";
import { parseJsonWith } from "../../src/parsing.ts";
import { bodyOf as value, pageSchema as page } from "./conformance-wire.ts";
import { propertyRuns } from "./property-budget.ts";
import { type StorageEngine, storageEngines } from "./storage-engines.ts";

const baseUrl = "https://example.test/scope/";
const FAULT_STATUS = {
  internal: HTTP_STATUS.INTERNAL_SERVER_ERROR,
  upstream: HTTP_STATUS.BAD_GATEWAY,
} as const;

type Service = Awaited<ReturnType<StorageEngine["open"]>>;
type Send = (path: string, options?: RequestInit) => Promise<Response>;
const sendTo =
  (handle: (request: Request) => Promise<Response>): Send =>
  (path, options) =>
    handle(new Request(new URL(path, baseUrl), options));

// Opens one store, serves it under any list cap, and closes it afterwards.
async function withStore(
  engine: StorageEngine,
  run: (
    service: Service,
    endpoint: (maxListLimit: number) => Send,
  ) => Promise<void>,
): Promise<void> {
  const service = await engine.open();
  try {
    await run(service, (maxListLimit) =>
      sendTo(
        createBdpHandler({ baseUrl, service, openapi: "{}", maxListLimit }),
      ),
    );
  } finally {
    await service.close();
  }
}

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
  it("honors the advertised list cap when a limit is omitted", async () => {
    await withStore(engine, async (_service, endpoint) => {
      const send = endpoint(1);
      for (const name of ["one", "two"])
        await send(name, { method: "PUT", body: '{"type":"note","body":1}' });
      const first = await value(await send("-/list"), page);
      expect(first.items).toHaveLength(1);
      expect(first.cursor).toBeDefined();
    });
  });
  it("includes readable intrinsics in inventory and immutable history", async () => {
    await withStore(engine, async (service, endpoint) => {
      const first = endpoint(2);
      const old = await value(await first("sys/capabilities"), resourceSchema);
      const inventory = await value(await first("-/list"), page);
      expect(inventory.items.map((item) => item.id.id)).toEqual([
        "sys/capabilities",
        "sys/changes",
      ]);
      expect(inventory.items[1]?.body).toMatchObject({
        direction: "source",
        pullSchema: {
          $ref: baseUrl + "bdp/openapi#/components/schemas/ChangeEvent",
        },
      });
      const newer = endpoint(3);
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
      const withoutFeed = sendTo(
        createBdpHandler({ baseUrl, service: remaining, openapi: "{}" }),
      );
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
    const faults: FaultReport[] = [];
    const handle = createBdpHandler({
      service,
      baseUrl,
      openapi: "{}",
      mintCause: () => "closed-store",
      reportFault: (report) => faults.push(report),
    });
    await service.close();
    const response = await handle(new Request(new URL("item", baseUrl)));
    expect(response.status).toBe(FAULT_STATUS[engine.faultKind]);
    expect(faults).toHaveLength(1);
    expect(faults[0]).toMatchObject({ cause: "closed-store" });
    expect(faults[0]?.error).toBeInstanceOf(AppError);
    expect(faults[0]?.error).toMatchObject({ kind: engine.faultKind });
  });
});
