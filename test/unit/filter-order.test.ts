import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { type JsonValue, resourceSchema } from "../../src/contracts.ts";
import { matchesFilter } from "../../src/domain/resource-value.ts";
import { propertyRuns } from "./property-budget.ts";

type CompareOp = "eq" | "ne" | "lt" | "le" | "gt" | "ge";

// Whether a resource whose body holds `found` at `n` meets `n <op> value`.
function holds(found: JsonValue, op: CompareOp, value: JsonValue): boolean {
  const resource = resourceSchema.parse({
    id: { id: "compared" },
    type: "compared",
    body: { n: found },
  });
  return matchesFilter(resource, [
    { kind: "compare", field: ["body", "n"], op, value },
  ]);
}

const verdicts = (
  found: JsonValue,
  value: JsonValue,
): Readonly<Record<CompareOp, boolean>> => ({
  eq: holds(found, "eq", value),
  ne: holds(found, "ne", value),
  lt: holds(found, "lt", value),
  le: holds(found, "le", value),
  gt: holds(found, "gt", value),
  ge: holds(found, "ge", value),
});

const codePoints = (text: string): ReadonlyArray<number> =>
  Array.from(text, (char) => char.codePointAt(0) ?? 0);

function compareCodePointLists(
  left: ReadonlyArray<number>,
  right: ReadonlyArray<number>,
): number {
  for (let index = 0; index < Math.min(left.length, right.length); index++) {
    const step = (left[index] ?? 0) - (right[index] ?? 0);
    if (step !== 0) return Math.sign(step);
  }
  return Math.sign(left.length - right.length);
}

const jsonType = (value: JsonValue): string =>
  value === null ? "null" : typeof value;

const scalar = fc.oneof(
  fc.constant(null),
  fc.boolean(),
  fc.integer(),
  fc.double({ noNaN: true, noDefaultInfinity: true }),
  fc.string({ unit: "binary" }),
);
const structured = fc.oneof(
  fc.array(scalar, { minLength: 1, maxLength: 3 }),
  fc.dictionary(fc.string({ maxLength: 3 }), scalar, { minKeys: 1 }),
);
const runs = { numRuns: propertyRuns({ ci: 200, local: 400 }) };

describe("filter comparison order", () => {
  it("orders scalars of one JSON type totally: exactly one of lt, eq and gt holds", () => {
    fc.assert(
      fc.property(scalar, scalar, (found, value) => {
        fc.pre(jsonType(found) === jsonType(value));
        const verdict = verdicts(found, value);
        expect(
          [verdict.lt, verdict.eq, verdict.gt].filter(Boolean),
        ).toHaveLength(1);
        expect(verdict).toStrictEqual({
          ...verdict,
          ne: !verdict.eq,
          le: verdict.lt || verdict.eq,
          ge: verdict.gt || verdict.eq,
        });
        expect(holds(value, "gt", found)).toBe(verdict.lt);
      }),
      runs,
    );
  });

  it("is transitive", () => {
    fc.assert(
      fc.property(scalar, scalar, scalar, (first, second, third) => {
        fc.pre(holds(first, "lt", second) && holds(second, "lt", third));
        expect(holds(first, "lt", third)).toBe(true);
      }),
      runs,
    );
  });

  it("never orders a value against an operand of another JSON type", () => {
    fc.assert(
      fc.property(scalar, scalar, (found, value) => {
        fc.pre(jsonType(found) !== jsonType(value));
        expect({ found, value, ...verdicts(found, value) }).toStrictEqual({
          found,
          value,
          eq: false,
          ne: true,
          lt: false,
          le: false,
          gt: false,
          ge: false,
        });
      }),
      runs,
    );
    expect(verdicts(false, true)).toMatchObject({ lt: true, gt: false });
  });

  it("orders numbers by value and strings by code point", () => {
    fc.assert(
      fc.property(
        fc.double({ noNaN: true, noDefaultInfinity: true }),
        fc.double({ noNaN: true, noDefaultInfinity: true }),
        (found, value) => {
          expect(holds(found, "lt", value)).toBe(found < value);
        },
      ),
      runs,
    );
    fc.assert(
      fc.property(
        fc.string({ unit: "binary" }),
        fc.string({ unit: "binary" }),
        (found, value) => {
          expect(holds(found, "lt", value)).toBe(
            compareCodePointLists(codePoints(found), codePoints(value)) < 0,
          );
        },
      ),
      runs,
    );
  });

  it("matches structured values by deep equality and never orders them", () => {
    fc.assert(
      fc.property(structured, scalar, (value, other) => {
        const copy = structuredClone(value);
        expect(verdicts(value, copy)).toMatchObject({ eq: true, ne: false });
        for (const [found, target] of [
          [value, other],
          [other, value],
          [value, copy],
        ] as const)
          for (const op of ["lt", "le", "gt", "ge"] as const)
            expect(holds(found, op, target)).toBe(false);
      }),
      runs,
    );
  });
});
