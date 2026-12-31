import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { type JsonValue, jsonValueSchema } from "../../src/contracts.ts";
import type { BeadSchema, RecordSchema } from "../../src/contracts/model.ts";
import { typeKey } from "../../src/domain/packages/schemas.ts";
import { comparable, valueProblem } from "../../src/domain/packages/value.ts";
import { localized } from "../../src/domain/references.ts";
import { requireDefined } from "../../src/result.ts";
import {
  acmeAuthority,
  acmePackage,
  catalogOf,
  SET1_IMPORTS,
} from "./host-package.ts";
import { propertyRuns } from "./property-budget.ts";

// What an installed declaration admits, as Core checks a body against it.

const catalog = catalogOf(
  acmePackage({
    definition: {
      imports: SET1_IMPORTS,
      beadSchemas: {
        Tree: {
          properties: {
            name: { type: "string" },
            children: { type: "array", items: { type: "Tree" } },
          },
        },
        Shape: {
          arms: {
            circle: { properties: { r: { type: "number", minimum: 0 } } },
            square: { properties: { side: { type: "model.integer" } } },
          },
        },
      },
      beadTypes: {
        Sample: {
          properties: {
            word: {
              type: "string",
              minLength: 2,
              maxLength: 3,
              pattern: "^[a-z]",
              format: "not-checked",
              optional: true,
            },
            count: {
              type: "number",
              exclusiveMinimum: 0,
              multipleOf: 0.1,
              optional: true,
            },
            whole: { type: "model.integer", optional: true },
            data: { type: "bytes", optional: true },
            tags: {
              type: "array",
              items: { type: "string" },
              minItems: 1,
              uniqueItems: true,
              optional: true,
            },
            people: {
              type: "set",
              on: ["name"],
              items: { properties: { name: { type: "string" } } },
              optional: true,
            },
            choice: {
              anyOf: [{ const: "a" }, { type: "number" }],
              optional: true,
            },
            shape: { type: "Shape", optional: true },
            tree: { type: "Tree", optional: true },
            pair: {
              type: "tuple",
              elements: [{ type: "model.integer" }, { type: "bool" }],
              optional: true,
            },
            absent: { type: "never", optional: true },
            titles: {
              properties: { en: { type: "string" } },
              additionalProperties: { type: "string", minLength: 2 },
              optional: true,
            },
            loose: {
              properties: {},
              additionalProperties: { type: "any" },
              optional: true,
            },
            reference: {
              type: "core.ref",
              arguments: [{ type: "any" }],
              optional: true,
            },
          },
        },
      },
    },
  }),
);
const sample = requireDefined(
  catalog.types.get(
    typeKey({ authority: acmeAuthority("1.0.0"), type: "Sample" }),
  ),
  "Sample is not installed",
);
const problemOf = (value: JsonValue) =>
  valueProblem({
    schema: sample.schema,
    value,
    schemas: catalog.schemas,
    at: "body",
  });

describe("checking a value against an installed type", () => {
  it.each<[string, JsonValue]>([
    ["nothing optional", {}],
    ["a constrained string", { word: "ab" }],
    ["astral characters counted once", { word: "a\u{1F600}" }],
    ["a decimal multiple", { count: 0.3 }],
    ["an integer spelled as a float", { whole: 2.0 }],
    ["base64", { data: "AAEC" }],
    ["distinct items", { tags: ["a", "b"] }],
    ["a set distinct by its key", { people: [{ name: "a" }, { name: "b" }] }],
    ["one alternative", { choice: "a" }],
    ["the other alternative", { choice: 3 }],
    ["a tagged arm", { shape: { kind: "circle", r: 1 } }],
    [
      "a recursive value",
      { tree: { name: "r", children: [{ name: "c", children: [] }] } },
    ],
    ["a tuple", { pair: [1, true] }],
    ["extra members of one type", { titles: { en: "a", "a/b": "ok" } }],
    ["open members", { loose: { anything: [1, { deep: null }] } }],
    [
      "a reference",
      { reference: { scope: "https://x.example/", id: "a", rev: "r" } },
    ],
  ])("admits %s", (_name, value) => {
    expect(problemOf(value)).toBeUndefined();
  });

  it.each<[string, JsonValue, RegExp]>([
    ["a short string", { word: "a" }, /body\/word must be at least 2/u],
    ["a long string", { word: "abcd" }, /at most 3/u],
    ["an unmatched pattern", { word: "Ab" }, /matching/u],
    ["a bound", { count: 0 }, /more than 0/u],
    ["an inexact multiple", { count: 0.25 }, /multiple of 0.1/u],
    ["a fraction", { whole: 1.5 }, /an integer/u],
    ["text that is not base64", { data: "not base64!" }, /base64/u],
    ["too few items", { tags: [] }, /at least 1 items/u],
    ["repeated items", { tags: ["a", "a"] }, /distinct items/u],
    [
      "a repeated key",
      { people: [{ name: "a" }, { name: "a" }] },
      /distinct by name/u,
    ],
    ["neither alternative", { choice: "b" }, /one of the declared/u],
    [
      "an unknown arm",
      { shape: { kind: "hexagon" } },
      /kind must be one of circle, square/u,
    ],
    [
      "an arm's payload",
      { shape: { kind: "square", side: 1.5 } },
      /an integer/u,
    ],
    [
      "a deep mistake",
      { tree: { name: "r", children: [{ name: 1, children: [] }] } },
      /body\/tree/u,
    ],
    ["a tuple out of order", { pair: [true, 1] }, /body\/pair\/0 must be an/u],
    ["a short tuple", { pair: [1] }, /body\/pair must be .* exactly 2/u],
    [
      "a value where none fits",
      { absent: null },
      /body\/absent must be absent/u,
    ],
    ["a mistyped extra", { titles: { en: "a", fr: "x" } }, /body\/titles\/fr/u],
    ["an undeclared member", { other: 1 }, /body\/other is not declared/u],
    [
      "a malformed reference",
      { reference: { id: "a", extra: 1 } },
      /a resource reference/u,
    ],
  ])("names the place of %s", (_name, value, problem) => {
    expect(problemOf(value)).toMatch(problem);
  });

  it("coerces nothing and fills nothing in", () => {
    fc.assert(
      fc.property(fc.jsonValue(), (value) => {
        const record: RecordSchema = {
          kind: "record",
          properties: [
            {
              name: "v",
              type: { kind: "scalar", of: "string" },
              required: true,
            },
          ],
        };
        const problem = valueProblem({
          schema: record,
          value: jsonValueSchema.parse({ v: value }),
          schemas: catalog.schemas,
        });
        expect(problem === undefined).toBe(typeof value === "string");
      }),
      { numRuns: propertyRuns({ ci: 100, local: 300 }) },
    );
  });

  it("installs a recursive type as a name for a finite schema", () => {
    const tree = sample.schema.properties.find(({ name }) => name === "tree");
    const schema: BeadSchema = requireDefined(tree, "tree is declared").type;
    expect(schema).toMatchObject({
      kind: "type-ref",
      id: { memberName: "Tree" },
    });
    for (const [value, fits] of [
      [{ name: "r", children: [] }, true],
      [
        {
          name: "r",
          children: [{ name: "c", children: [{ name: "d", children: [] }] }],
        },
        true,
      ],
      [{ name: "r" }, false],
      [{ name: "r", children: [{ name: "c", children: [], extra: 1 }] }, false],
    ] as const)
      expect(
        valueProblem({ schema, value, schemas: catalog.schemas }) === undefined,
      ).toBe(fits);
  });
});

describe("a value written as one alternative of a union", () => {
  const HOME = "https://home.example/bdp/";
  type Held = Readonly<{ schema: BeadSchema; value: JsonValue }>;
  const wrapped = fc.array(fc.constantFrom("union", "array"), { maxLength: 4 });
  // What a value is under any depth of unions and arrays.
  const wrap = (layers: ReadonlyArray<string>, inner: Held): Held =>
    layers.reduce<Held>(
      ({ schema, value }, layer) =>
        layer === "array" ?
          { schema: { kind: "array", element: schema }, value: [value] }
        : {
            schema: {
              kind: "union",
              options: [{ kind: "scalar", of: "bool" }, schema],
            },
            value,
          },
      inner,
    );

  it("equals the same set in any order, however deep the alternative", () => {
    const numbers = fc.uniqueArray(fc.integer({ min: 0, max: 50 }));
    const shuffled = numbers.chain((items) =>
      fc.tuple(
        fc.constant(items),
        fc.shuffledSubarray(items, {
          minLength: items.length,
          maxLength: items.length,
        }),
      ),
    );
    const set: BeadSchema = {
      kind: "set",
      element: { kind: "scalar", of: "number" },
    };
    fc.assert(
      fc.property(wrapped, shuffled, (layers, [left, right]) => {
        const one = wrap(layers, { schema: set, value: left });
        const other = wrap(layers, { schema: set, value: right });
        expect(
          comparable(catalog.schemas, one.schema, one.value),
        ).toStrictEqual(comparable(catalog.schemas, other.schema, other.value));
      }),
      { numRuns: propertyRuns({ ci: 200, local: 500 }) },
    );
  });

  it("spells every reference to its own scope one way, and no other", () => {
    const scope = fc.constantFrom(
      undefined,
      null,
      HOME,
      "uri",
      "https://other.example/",
    );
    fc.assert(
      fc.property(
        wrapped,
        scope,
        fc.stringMatching(/^[a-z]+$/u),
        (layers, at, id) => {
          const reference = at === undefined ? { id } : { scope: at, id };
          const { schema, value } = wrap(layers, {
            schema: { kind: "ref" },
            value: reference,
          });
          const local = at === undefined || at === null || at === HOME;
          const spelled = localized({ ...catalog, home: HOME }, schema, value);
          expect(spelled).toStrictEqual(
            wrap(layers, {
              schema: { kind: "ref" },
              value: local ? { id } : reference,
            }).value,
          );
          expect(
            localized({ ...catalog, home: HOME }, schema, spelled),
          ).toStrictEqual(spelled);
        },
      ),
      { numRuns: propertyRuns({ ci: 200, local: 500 }) },
    );
  });
});
