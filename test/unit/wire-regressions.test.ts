import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { HTTP_STATUS, resourceRefSchema } from "../../src/contracts.ts";
import { AppError } from "../../src/errors.ts";
import { parseJsonWith } from "../../src/parsing.ts";
import { serve } from "./http-fixture.ts";
import { propertyRuns } from "./property-budget.ts";
import { storageEngines } from "./storage-engines.ts";

const FAULT_STATUS = {
  internal: HTTP_STATUS.INTERNAL_SERVER_ERROR,
  upstream: HTTP_STATUS.BAD_GATEWAY,
} as const;

describe("a reference on the wire", () => {
  const admits = (ref: object): boolean =>
    resourceRefSchema.safeParse(ref).success;

  it.each(["a@b", "", "/a", "a/", "a//b", ".", "a/../b", "a/-/b", "-"])(
    "names no resource %j",
    (id) => {
      expect(admits({ id })).toBe(false);
      expect(admits({ scope: "https://other.example/", id })).toBe(false);
    },
  );

  it("holds any other path, any revision and any absolute URI", () => {
    for (const ref of [
      { id: "projects/acme/a-b" },
      { id: "--" },
      { id: "a", rev: "r@1/-/x" },
      { scope: "uri", id: "https://site.example/a@b/-/c" },
    ])
      expect({ ref, admits: admits(ref) }).toStrictEqual({ ref, admits: true });
  });
});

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

// What a shared conformance case cannot reach: a store that has closed.
describe.each(storageEngines)("TypeGraph $name BDP wire", (engine) => {
  it("answers a closed store with a reported fault of the engine's kind", async () => {
    const store = await engine.open();
    const { send, faults } = serve({ store });
    await store.close();
    const response = await send("item");
    expect(response.status).toBe(FAULT_STATUS[engine.faultKind]);
    expect(faults).toHaveLength(1);
    expect(faults[0]?.error).toBeInstanceOf(AppError);
    expect(faults[0]?.error).toMatchObject({ kind: engine.faultKind });
  });
});
