import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { isLive, type JsonValue, resourceSchema } from "../../src/contracts.ts";
import {
  type BeadSchema,
  beadSchemaSchema,
  type PropertySchema,
  type RecordSchema,
} from "../../src/contracts/model.ts";
import { applyEdit } from "../../src/domain/edits.ts";
import { isJsonObject } from "../../src/domain/json.ts";
import { refinementProblem } from "../../src/domain/packages/refinement.ts";
import { type Schemas, typeKey } from "../../src/domain/packages/schemas.ts";
import { isDisjoint } from "../../src/domain/packages/unions.ts";
import { valueProblem } from "../../src/domain/packages/value.ts";
import { declaredPaths, occurrencesOf } from "../../src/domain/references.ts";
import { requireDefined } from "../../src/result.ts";
import {
  acmeAuthority,
  acmePackage,
  catalogOf,
  SET1_IMPORTS,
} from "./host-package.ts";
import { propertyRuns } from "./property-budget.ts";

// The arms that say exactly what a value holds: tuples, records whose further
// members have a type, and the type no value has.

const schemas: Schemas = {
  named: ({ id }) => {
    throw new TypeError(`Nothing is named ${id.memberName}`);
  },
  link: ({ memberName }) => {
    throw new TypeError(`Nothing is named ${memberName}`);
  },
  body: () => undefined,
};
const fits = (schema: BeadSchema, value: JsonValue): boolean =>
  valueProblem({ schema, value, schemas }) === undefined;

// Few enough names and values that two schemas drawn apart often meet.
const names = fc.constantFrom("a", "b", "c");
const { schema: schemaOf } = fc.letrec<{ schema: BeadSchema }>((tie) => ({
  schema: fc.oneof(
    { maxDepth: 3, withCrossShrink: true },
    fc.constant<BeadSchema>({ kind: "never" }),
    fc.constant<BeadSchema>({ kind: "any" }),
    fc
      .constantFrom("number", "integer", "bool", "string")
      .map((of): BeadSchema => ({ kind: "scalar", of })),
    fc
      .constantFrom(0, 1, "x", true)
      .map((value): BeadSchema => ({ kind: "literal", value })),
    fc
      .array(tie("schema"), { minLength: 2, maxLength: 3 })
      .map((elements): BeadSchema => ({ kind: "tuple", elements })),
    tie("schema").map((element): BeadSchema => ({ kind: "array", element })),
    fc
      .array(tie("schema"), { minLength: 1, maxLength: 2 })
      .map((options): BeadSchema => ({ kind: "union", options })),
    recordOf(tie("schema")),
  ),
}));
function recordOf(
  schema: fc.Arbitrary<BeadSchema>,
): fc.Arbitrary<RecordSchema> {
  const property: fc.Arbitrary<PropertySchema> = fc.record({
    name: names,
    type: schema,
    required: fc.boolean(),
  });
  return fc
    .tuple(
      fc.uniqueArray(property, {
        maxLength: 2,
        selector: ({ name }) => name,
      }),
      fc.option(schema, { nil: undefined }),
    )
    .map(([properties, additionalProperties]) => ({
      kind: "record",
      properties,
      ...(additionalProperties === undefined ? {} : { additionalProperties }),
    }));
}
const valueOf: fc.Arbitrary<JsonValue> = fc.letrec<{ value: JsonValue }>(
  (tie) => ({
    value: fc.oneof(
      { maxDepth: 3 },
      fc.constantFrom<JsonValue>(0, 1, 0.5, "x", "y", true, null),
      fc.array(tie("value"), { maxLength: 3 }),
      fc.dictionary(names, tie("value"), { maxKeys: 3 }),
    ),
  }),
).value;
const values = fc.array(valueOf, { minLength: 1, maxLength: 20 });
const runs = { numRuns: propertyRuns({ ci: 2000, local: 4000 }) };

describe("comparing schemas", () => {
  it("calls a record a refinement only where its values are all its parent's", () => {
    let refined = 0;
    fc.assert(
      fc.property(
        recordOf(schemaOf),
        recordOf(schemaOf),
        values,
        (child, parent, candidates) => {
          // A child may add to a closed parent, so only what it shares is held.
          if (refinementProblem(schemas, child, parent) !== undefined) return;
          refined += 1;
          const known = new Set(parent.properties.map(({ name }) => name));
          const shared = (value: JsonValue): JsonValue =>
            isJsonObject(value) && parent.additionalProperties === undefined ?
              Object.fromEntries(
                Object.entries(value).filter(([name]) => known.has(name)),
              )
            : value;
          expect(
            candidates.filter(
              (value) => fits(child, value) && !fits(parent, shared(value)),
            ),
          ).toStrictEqual([]);
        },
      ),
      runs,
    );
    expect(refined).toBeGreaterThan(0);
  });

  it("calls two schemas disjoint only where no value is of both", () => {
    fc.assert(
      fc.property(schemaOf, schemaOf, values, (left, right, candidates) => {
        if (!isDisjoint(schemas, left, right)) return;
        for (const value of candidates)
          expect(fits(left, value) && fits(right, value)).toBe(false);
      }),
      runs,
    );
  });

  it("tells tuples apart by length, and by one place that cannot agree", () => {
    const tuple = (...elements: BeadSchema[]): BeadSchema => ({
      kind: "tuple",
      elements,
    });
    const ONE: BeadSchema = { kind: "literal", value: 1 };
    const TWO: BeadSchema = { kind: "literal", value: 2 };
    expect(isDisjoint(schemas, tuple(ONE, ONE), tuple(ONE, ONE, ONE))).toBe(
      true,
    );
    expect(isDisjoint(schemas, tuple(ONE, ONE), tuple(ONE, TWO))).toBe(true);
    expect(isDisjoint(schemas, tuple(ONE, TWO), tuple(ONE, TWO))).toBe(false);
  });

  const NO_PROBLEM = /^$/u;
  const extras = (additionalProperties?: BeadSchema): RecordSchema => ({
    kind: "record",
    properties: [],
    ...(additionalProperties === undefined ? {} : { additionalProperties }),
  });
  const STRING: BeadSchema = { kind: "scalar", of: "string" };
  const named = (type: BeadSchema): RecordSchema => ({
    kind: "record",
    properties: [{ name: "a", type, required: false }],
  });
  it.each<[string, RecordSchema, RecordSchema, RegExp]>([
    ["closes an open parent", extras(), extras(STRING), NO_PROBLEM],
    ["opens a closed parent", extras({ kind: "any" }), extras(), NO_PROBLEM],
    [
      "widens the extras",
      extras({ kind: "any" }),
      extras(STRING),
      /additional members/u,
    ],
    [
      "names a member the extras refuse",
      named({ kind: "scalar", of: "bool" }),
      extras(STRING),
      /a admits values/u,
    ],
    ["names one they admit", named(STRING), extras(STRING), NO_PROBLEM],
    [
      "lengthens a tuple",
      named({ kind: "tuple", elements: [STRING, STRING, STRING] }),
      named({ kind: "tuple", elements: [STRING, STRING] }),
      /a admits values/u,
    ],
    ["rules a member out", named({ kind: "never" }), named(STRING), NO_PROBLEM],
  ])("judges a child that %s", (_name, child, parent, problem) => {
    const found = refinementProblem(schemas, child, parent) ?? "";
    expect(found).toMatch(problem);
  });
});

describe("references in tuples and further members", () => {
  const authority = acmeAuthority("1.0.0");
  const ref = { type: "core.ref", arguments: [{ type: "any" }] };
  const catalog = catalogOf(
    acmePackage({
      definition: {
        imports: SET1_IMPORTS,
        beadTypes: {
          Board: {
            properties: {
              pair: { type: "tuple", elements: [{ type: "string" }, ref] },
              byName: { properties: {}, additionalProperties: ref },
            },
            additionalProperties: ref,
          },
        },
      },
    }),
  );

  it("finds each at its own place, under the path that declares it", () => {
    const board = resourceSchema.parse({
      id: { id: "board" },
      type: "Board",
      authority,
      body: {
        pair: ["x", { id: "one" }],
        byName: { "a/b": { id: "two" } },
        other: { id: "three" },
      },
    });
    if (!isLive(board)) throw new TypeError("The board is live");
    expect(
      occurrencesOf(catalog, board).map(({ pointer, target }) => [
        pointer,
        target.id,
      ]),
    ).toStrictEqual([
      ["/pair/1", "one"],
      ["/byName/a~1b", "two"],
      ["/other", "three"],
    ]);
    const { schema } = requireDefined(
      catalog.types.get(typeKey({ authority, type: "Board" })),
      "Board",
    );
    expect(schema.additionalProperties).toBeDefined();
    expect([...declaredPaths(catalog)]).toEqual(
      expect.arrayContaining(["pair", "byName"]),
    );
  });
});

describe("an edit of what the service wrote", () => {
  const stamped = {
    kind: "record",
    properties: [
      {
        name: "stamp",
        type: { kind: "any" },
        required: false,
        access: "readonly",
      },
    ],
    additionalProperties: { kind: "any" },
  };
  const schema = beadSchemaSchema.parse({
    kind: "record",
    properties: [
      {
        name: "pair",
        type: { kind: "tuple", elements: [stamped, stamped] },
        required: true,
      },
    ],
    additionalProperties: stamped,
  });
  const current = { pair: [{ stamp: 1 }, { stamp: 2 }], extra: { stamp: 3 } };
  const edit = (value: Readonly<Record<string, JsonValue>>) =>
    applyEdit({
      edit: { kind: "merge", value },
      current,
      absentMerges: false,
      schema,
      schemas,
      author: "caller",
    });

  it("keeps it in its place of a tuple and under any member name", () => {
    expect(
      edit({ pair: [{ note: "x" }, { note: "y" }], extra: { note: "z" } }),
    ).toStrictEqual({
      ok: true,
      value: {
        pair: [
          { note: "x", stamp: 1 },
          { note: "y", stamp: 2 },
        ],
        extra: { note: "z", stamp: 3 },
      },
    });
  });

  it.each<[string, Readonly<Record<string, JsonValue>>]>([
    ["trades places", { pair: [{ stamp: 2 }, { stamp: 1 }] }],
    ["writes one member's", { extra: { stamp: 4 } }],
    ["writes a new member's", { fresh: { stamp: 3 } }],
  ])("refuses one that %s", (_name, value) => {
    expect(edit(value)).toMatchObject({
      ok: false,
      error: { code: "validation-failed" },
    });
  });
});
