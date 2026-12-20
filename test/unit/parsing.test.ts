import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { LIMITS } from "../../src/contracts.ts";
import { compareCodeUnits } from "../../src/domain/compare.ts";
import {
  AppError,
  guardLocal,
  guardUpstream,
  UpstreamError,
} from "../../src/errors.ts";
import {
  duplicateMember,
  nestsTooDeep,
  parseJson,
  parseJsonWith,
} from "../../src/parsing.ts";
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

  it("refuses JSON nested past the depth limit by structure, not by brackets inside strings", () => {
    // How many arrays and objects enclose the deepest value.
    const depthOf = (value: unknown): number =>
      typeof value === "object" && value !== null ?
        1 + Math.max(0, ...Object.values(value).map(depthOf))
      : 0;
    const shallow = fc
      .jsonValue({ maxDepth: 4 })
      .filter((value) => depthOf(value) >= 1);
    // Wraps a value in containers until it nests exactly `depth` deep.
    const wrapped = (value: unknown, depth: number, keys: string): string => {
      let text = JSON.stringify(value);
      for (let level = depthOf(value); level < depth; level++)
        text =
          keys.charCodeAt(level % keys.length) % 2 === 0 ?
            `[${text}]`
          : `{${JSON.stringify(keys)}:${text}}`;
      return text;
    };
    fc.assert(
      fc.property(shallow, fc.string({ minLength: 1 }), (value, keys) => {
        const atLimit = wrapped(value, LIMITS.jsonDepth, keys);
        const parsed = parseJson(atLimit);
        expect(parsed.ok).toBe(true);
        expect(parsed.ok ? depthOf(parsed.value) : 0).toBe(LIMITS.jsonDepth);
        expect(
          parseJson(wrapped(value, LIMITS.jsonDepth + 1, keys)),
        ).toMatchObject({ ok: false, error: { kind: "depth" } });
      }),
      { numRuns: propertyRuns({ ci: 100, local: 200 }) },
    );
    const brackets = JSON.stringify('[{\\"'.repeat(LIMITS.jsonDepth));
    expect(nestsTooDeep(`[${brackets}]`)).toBe(false);
    // Far beyond what a recursive walk survives, refused without one.
    const hostile = "[".repeat(100_000) + "]".repeat(100_000);
    expect(parseJson(hostile)).toMatchObject({
      ok: false,
      error: { kind: "depth" },
    });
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
    const typed = new AppError("validation", "already claimed");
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

  it("orders strings deterministically with compareCodeUnits", () => {
    fc.assert(
      fc.property(fc.string(), fc.string(), (a, b) => {
        const forward = compareCodeUnits(a, b);
        const backward = compareCodeUnits(b, a);
        expect(forward).toBe(-backward === 0 ? 0 : -backward);
        expect(forward === 0).toBe(a === b);
      }),
      { numRuns: propertyRuns({ ci: 100, local: 200 }) },
    );
  });

  it("finds a repeated member name wherever it stands and however it is spelled", () => {
    // Long gaps are drawn as often as short ones: a bounded lookahead once
    // lost names whose colon stood past its reach.
    const whitespace = fc.constantFrom(" ", "\n", "\t");
    const space = fc.oneof(
      fc.string({ unit: whitespace, maxLength: 8 }),
      fc.string({ unit: whitespace, minLength: 64, maxLength: 300 }),
    );
    const escaped = (name: string): string =>
      `"${Array.from({ length: name.length }, (_, index) => `\\u${name.charCodeAt(index).toString(16).padStart(4, "0")}`).join("")}"`;
    fc.assert(
      fc.property(
        fc.dictionary(fc.string(), fc.jsonValue(), { minKeys: 1 }),
        fc.array(fc.string(), { maxLength: 3 }),
        space,
        fc.boolean(),
        (record, path, gap, escape) => {
          const [name = ""] = Object.keys(record);
          const wrap = (text: string): string =>
            path.reduceRight(
              (inner, key) =>
                `{"other":1,${JSON.stringify(`k${key}`)}:[0,${inner}]}`,
              text,
            );
          const text = JSON.stringify(record);
          expect(duplicateMember(wrap(text))).toBeUndefined();
          const spelled = escape ? escaped(name) : JSON.stringify(name);
          const repeated = `${text.slice(0, -1)},${spelled}${gap}:0}`;
          expect(duplicateMember(wrap(repeated))).toStrictEqual([
            ...path.flatMap((key) => [`k${key}`, "1"]),
            name,
          ]);
        },
      ),
      { numRuns: propertyRuns({ ci: 200, local: 500 }) },
    );
  });
});
