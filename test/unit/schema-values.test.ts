import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { type JsonValue, jsonValueSchema } from "../../src/contracts.ts";
import type { BeadSchema, RecordSchema } from "../../src/contracts/model.ts";
import { typeKey } from "../../src/domain/packages/relationships.ts";
import { valueProblem } from "../../src/domain/packages/value.ts";
import { relationshipSchemas } from "../../src/domain/references.ts";
import { requireDefined } from "../../src/result.ts";
import {
  acmeAuthority,
  acmePackage,
  catalogOf,
  SET1_IMPORTS,
} from "./host-package.ts";
import { jsonOf } from "./http-fixture.ts";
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
    relationships: relationshipSchemas(catalog),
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
          open: false,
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
          relationships: relationshipSchemas(catalog),
        });
        expect(problem === undefined).toBe(typeof value === "string");
      }),
      { numRuns: propertyRuns({ ci: 100, local: 300 }) },
    );
  });

  it("agrees with the JSON Schema it publishes for a recursive type", () => {
    const tree = sample.schema.properties.find(({ name }) => name === "tree");
    const schema: BeadSchema = requireDefined(tree, "tree is declared").type;
    expect(schema.kind).toBe("json-type");
    const published =
      schema.kind === "json-type" && schema.jsonSchema.kind === "inline" ?
        z.fromJSONSchema(
          jsonOf(schema.jsonSchema.text, z.record(z.string(), z.unknown())),
        )
      : undefined;
    for (const value of [
      { name: "r", children: [] },
      {
        name: "r",
        children: [{ name: "c", children: [{ name: "d", children: [] }] }],
      },
      { name: "r" },
      { name: "r", children: [{ name: "c", children: [], extra: 1 }] },
    ])
      expect(published?.safeParse(value).success).toBe(
        valueProblem({
          schema,
          value,
          relationships: relationshipSchemas(catalog),
        }) === undefined,
      );
  });
});
