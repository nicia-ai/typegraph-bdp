import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { compareCodePoints } from "../../src/domain/compare.ts";
import {
  AppError,
  guardLocal,
  guardUpstream,
  UpstreamError,
} from "../../src/errors.ts";
import { parseJson, parseJsonWith } from "../../src/parsing.ts";
import { propertyRuns } from "./property-budget.ts";

describe("boundary parsing and errors", () => {
  it("never throws untyped errors on arbitrary JSON fuzz input", () => {
    fc.assert(
      fc.property(fc.string(), (raw) => {
        const result = parseJson(raw);
        expect(typeof result.ok).toBe("boolean");
      }),
      { numRuns: propertyRuns({ ci: 100, local: 200 }) },
    );
  });

  it("round-trips arbitrary JSON values through parseJson", () => {
    fc.assert(
      fc.property(fc.jsonValue(), (value) => {
        const serialized = JSON.stringify(value);
        const parsed = parseJson(serialized);
        expect(parsed.ok).toBe(true);
        expect(parsed.ok ? JSON.stringify(parsed.value) : undefined).toBe(
          serialized,
        );
      }),
      { numRuns: propertyRuns({ ci: 100, local: 200 }) },
    );
  });

  it("rejects extra keys with strictObject schemas via parseJsonWith", () => {
    const payloadSchema = z.strictObject({ id: z.string().min(1) }).readonly();
    const valid = parseJsonWith('{"id":"abc"}', payloadSchema);
    expect(valid).toEqual({ ok: true, value: { id: "abc" } });

    const extra = parseJsonWith('{"id":"abc","extra":1}', payloadSchema);
    expect(extra.ok).toBe(false);
  });

  it("wraps unknown upstream faults and passes typed faults through", async () => {
    await expect(
      guardUpstream("billing", () =>
        Promise.reject(new TypeError("socket closed")),
      ),
    ).rejects.toThrow(UpstreamError);
    const typed = new AppError("conflict", "already claimed");
    await expect(
      guardUpstream("billing", () => Promise.reject(typed)),
    ).rejects.toBe(typed);
    const local = guardLocal("disk", () =>
      Promise.reject(new TypeError("disk full")),
    );
    await expect(local).rejects.toMatchObject({
      kind: "internal",
      message: "disk: disk full",
    });
    await expect(local).rejects.not.toBeInstanceOf(UpstreamError);
  });

  it("orders strings deterministically with compareCodePoints", () => {
    fc.assert(
      fc.property(fc.string(), fc.string(), (a, b) => {
        const forward = compareCodePoints(a, b);
        const backward = compareCodePoints(b, a);
        expect(forward).toBe(-backward === 0 ? 0 : -backward);
        expect(forward === 0).toBe(a === b);
      }),
      { numRuns: propertyRuns({ ci: 100, local: 200 }) },
    );
  });
});
