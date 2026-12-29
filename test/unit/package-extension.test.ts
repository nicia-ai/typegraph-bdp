import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { isLive, type JsonValue, resourceSchema } from "../../src/contracts.ts";
import type { Catalog } from "../../src/domain/packages/catalog.ts";
import { distributionSchema } from "../../src/domain/packages/distribution.ts";
import type {
  ComputeProperty,
  PackageExtension,
} from "../../src/domain/packages/extension.ts";
import { typeKey } from "../../src/domain/packages/schemas.ts";
import {
  parseTypeApplication,
  type TypeApplication,
} from "../../src/domain/packages/type-expression.ts";
import { valueProblem } from "../../src/domain/packages/value.ts";
import { occurrencesOf } from "../../src/domain/references.ts";
import { type HostPackage, succeed } from "../../src/engine/implementation.ts";
import { err, ok, requireDefined } from "../../src/result.ts";
import {
  acmeAuthority,
  acmePackage,
  catalogOf,
  SET1_IMPORTS,
} from "./host-package.ts";
import { propertyRuns } from "./property-budget.ts";

// What a host supplies beside a distribution, and what its declarations may
// spell: computed properties, the tags of an abstract relationship, the writes
// of a type, type applications, and representations of a bead type.

const authority = acmeAuthority("1.0.0");
const acme = (type: string) => ({ authority, type });
const answering =
  (value: string): ComputeProperty =>
  () =>
    ok(value);

const hosting =
  (
    definition: Readonly<Record<string, unknown>>,
    extension: PackageExtension & Pick<HostPackage, "writes"> = {},
  ) =>
  (): Catalog =>
    catalogOf({
      ...acmePackage({ definition: { imports: SET1_IMPORTS, ...definition } }),
      ...extension,
    });

const SCORED = {
  beadTypes: {
    Parent: {
      properties: {
        score: { type: "string", access: "computed" },
        rank: { type: "string", access: "computed" },
      },
    },
    Child: { refines: "Parent", properties: {} },
  },
};

describe("a package's computed properties", () => {
  it("come from the nearest type that supplies each", () => {
    const parent = { score: answering("p"), rank: answering("p") };
    const child = { score: answering("c") };
    const { types } = hosting(SCORED, {
      computed: { Parent: parent, Child: child },
    })();
    const computed = types.get(typeKey(acme("Child")))?.computed;
    expect(computed?.get("score")).toBe(child.score);
    expect(computed?.get("rank")).toBe(parent.rank);
  });

  it.each([
    [
      "a computed property left out",
      { Parent: { score: answering("p") } },
      /nothing computes rank/u,
    ],
    [
      "code for a property that is not computed",
      {
        Parent: {
          score: answering("p"),
          rank: answering("p"),
          other: answering("p"),
        },
      },
      /other is supplied as computed but not declared so/u,
    ],
    [
      "code for a type it does not declare",
      {
        Parent: { score: answering("p"), rank: answering("p") },
        Stranger: { score: answering("p") },
      },
      /is extended but is no bead type/u,
    ],
  ])("refuse %s", (_name, computed, reason) => {
    expect(hosting(SCORED, { computed })).toThrow(reason);
  });
});

it("refuses writes for a type the package does not declare", () => {
  expect(
    hosting(
      { beadTypes: { A: { properties: {} } } },
      { writes: { Stranger: {} } },
    ),
  ).toThrow(/Stranger has writes but is no bead type/u);
});

it("refuses a hosted delete of a type that retires with its target", () => {
  expect(
    hosting(
      { beadTypes: { A: { properties: { target: { type: "string" } } } } },
      {
        retiresWith: { A: () => true },
        writes: { A: { delete: { prepare: () => ok(() => settled) } } },
      },
    ),
  ).toThrow(/A retires with its target, which runs no hosted delete/u);
});

const settled = Promise.resolve(succeed(null));
const refTo = (type: string) => ({ type: "core.ref", arguments: [{ type }] });
const LINKED = {
  beadSchemas: {
    Family: {
      refines: "model.Relationship",
      abstract: true,
      properties: {
        source: { ...refTo("Node"), access: "computed" },
        target: refTo("Node"),
      },
    },
    Middle: { refines: "Family", abstract: true, properties: {} },
    Near: { refines: "Middle", properties: {} },
    Far: {
      refines: "Family",
      properties: { reason: { type: "string", optional: true } },
    },
  },
  beadTypes: {
    Node: {
      properties: {
        links: { type: "set", items: { type: "Family" }, optional: true },
      },
    },
  },
};

describe("a link of an abstract relationship", () => {
  it("names its concrete relationship by its tag", () => {
    const catalog = hosting(LINKED, {
      relationshipTags: { Family: { near: "Near" } },
    })();
    const node = (link: object) =>
      resourceSchema.refine(isLive).parse({
        id: { id: "n" },
        ...acme("Node"),
        body: { links: [{ target: { id: "m" }, ...link }] },
      });
    const schema = requireDefined(
      catalog.types.get(typeKey(acme("Node"))),
      "Node",
    ).schema;
    const problem = (link: object) =>
      valueProblem({
        schema,
        value: node(link).body,
        schemas: catalog.schemas,
      });
    expect(
      occurrencesOf(catalog, node({ kind: "near" })).map(
        ({ relationship, pointer }) => [relationship?.type.type, pointer],
      ),
    ).toEqual([["Near", "/links/0/target"]]);
    expect(problem({ kind: "near" })).toBeUndefined();
    expect(problem({ kind: "elsewhere" })).toMatch(/kind/u);
    expect(problem({})).toMatch(/kind/u);
  });

  it.each([
    ["no tags", {}, /nothing tags the concrete relationship/u],
    [
      "a tag for an abstract relationship",
      { Family: { middle: "Middle" } },
      /names no concrete Family/u,
    ],
    [
      "a tag for a relationship with a payload of its own",
      { Family: { far: "Far" } },
      /does not share the payload/u,
    ],
    [
      "tags on a concrete relationship",
      { Family: { near: "Near" }, Near: { near: "Near" } },
      /only an abstract relationship is tagged/u,
    ],
    [
      "tags on what is no relationship",
      { Node: { near: "Near" } },
      /is tagged but is no relationship/u,
    ],
  ])("refuses %s", (_name, relationshipTags, reason) => {
    expect(hosting(LINKED, { relationshipTags })).toThrow(reason);
  });
});

const applicationArbitrary = fc.letrec<{ type: TypeApplication }>((tie) => ({
  type: fc.record(
    {
      type: fc.constantFrom("set", "ref", "model.Bead", "Memory"),
      arguments: fc.array(tie("type"), {
        minLength: 1,
        maxLength: 3,
        depthIdentifier: "type",
      }),
    },
    { requiredKeys: ["type"] },
  ),
})).type;

const print = ({ type, arguments: supplied }: TypeApplication): string =>
  supplied === undefined ? type : `${type}<${supplied.map(print).join(", ")}>`;

describe("a type written as an application", () => {
  it("parses back to what it was written from", () => {
    fc.assert(
      fc.property(applicationArbitrary, (application) => {
        expect(parseTypeApplication(print(application))).toEqual(
          ok(application),
        );
      }),
      { numRuns: propertyRuns({ ci: 200, local: 100 }) },
    );
  });

  it.each(["set<", "set<>", "set<ref>>", "<ref>", "set<ref> x", "set<a,>"])(
    "refuses %s",
    (text) => {
      expect(parseTypeApplication(text).ok).toBe(false);
    },
  );

  it("names the element of a collection, and only once", () => {
    const holding = (property: object) =>
      hosting({ beadTypes: { A: { properties: { x: property } } } });
    const { types } = holding({ type: "set<ref<A>>" })();
    expect(types.get(typeKey(acme("A")))?.schema.properties).toMatchObject([
      { name: "x", type: { kind: "set", element: { kind: "ref" } } },
    ]);
    expect(holding({ type: "set<string>", items: { type: "string" } })).toThrow(
      /names its element twice/u,
    );
  });
});

it("types a representation by every concrete type installed beneath it", () => {
  const shapes = acmePackage({
    definition: {
      imports: SET1_IMPORTS,
      beadTypes: {
        Shape: { abstract: true, properties: { area: { type: "number" } } },
        Square: { refines: "Shape", properties: { side: { type: "number" } } },
        Tile: { refines: "Shape", properties: { side: { type: "number" } } },
      },
      operations: {
        read: { parameters: {}, success: { type: "core.rep<Shape>" } },
      },
    },
    operations: { read: { prepare: () => err({ code: "invalid-parameter" }) } },
  });
  const { package: name, version } = shapes.distribution;
  const imported = requireDefined(
    shapes.distribution.authority,
    "acme authority",
  );
  const other: HostPackage = {
    distribution: distributionSchema.parse({
      package: "other",
      version: "1.0.0",
      authority: "urn:other",
      imports: { ...SET1_IMPORTS, [name]: { version, authority: imported } },
      beadTypes: {
        Circle: {
          refines: "acme.Shape",
          properties: { r: { type: "number" } },
        },
      },
    }),
    operations: {},
  };
  const problemIn = (
    { operations, schemas }: Catalog,
    representation: JsonValue,
  ): string | undefined => {
    const success = [...operations.values()].find(
      ({ member }) => member === "read",
    )?.body.signature.success;
    return valueProblem({
      schema: requireDefined(success, "read has no result"),
      value: representation,
      schemas,
    });
  };
  const square = {
    id: { id: "s" },
    type: "Square",
    authority: imported,
    body: { area: 4, side: 2 },
  };
  const circle = {
    id: { id: "c" },
    type: "Circle",
    authority: "urn:other",
    body: { area: 3, r: 1 },
  };
  expect(problemIn(catalogOf(shapes), square)).toBeUndefined();
  expect(problemIn(catalogOf(shapes), { ...square, body: { r: 1 } })).toMatch(
    /body\/r is not declared/u,
  );
  expect(problemIn(catalogOf(shapes), circle)).toMatch(
    /a representation of Shape/u,
  );
  expect(problemIn(catalogOf(shapes, other), circle)).toBeUndefined();
});
