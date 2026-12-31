import fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  isLive,
  isNameSegment,
  type JsonValue,
  type LiveResource,
  resourceSchema,
} from "../../src/contracts.ts";
import {
  type Condition,
  filterSchema,
  type QueryExpr,
  type SortKey,
  sortKeySchema,
} from "../../src/contracts/conditions.ts";
import { candidateTypes } from "../../src/domain/candidates.ts";
import { compareCodePoints } from "../../src/domain/compare.ts";
import { MODEL } from "../../src/domain/packages/authorities.ts";
import { typeKey } from "../../src/domain/packages/schemas.ts";
import { compileFilter, compileQuery } from "../../src/domain/predicate.ts";
import { declaredPaths } from "../../src/domain/references.ts";
import { rank } from "../../src/domain/search.ts";
import { sortResources } from "../../src/domain/sort.ts";
import { neighborsIn, referenceGraph } from "../../src/domain/traversal.ts";
import { walkGraph } from "../../src/engine/walk.ts";
import { AppError } from "../../src/errors.ts";
import { requireDefined } from "../../src/result.ts";
import {
  acmeAuthority,
  acmePackage,
  catalogOf,
  SET1_IMPORTS,
  trackerPackage,
} from "./host-package.ts";
import { propertyRuns } from "./property-budget.ts";
import { success } from "./storage-engines.ts";

const catalog = catalogOf(trackerPackage());
const authority = acmeAuthority("1.0.0");
const live = (
  id: string,
  body: object,
  type = "my/note",
  owner?: string,
): LiveResource => {
  const parsed = resourceSchema.parse({
    id: { id },
    type,
    ...(owner === undefined ? {} : { authority: owner }),
    body,
  });
  if (!isLive(parsed)) throw new AppError("internal", `${id} is retired`);
  return parsed;
};
const ids = (resources: ReadonlyArray<LiveResource>): ReadonlyArray<string> =>
  resources.map(({ id }) => id.id);

const field = (...path: ReadonlyArray<string>) => ["body", ...path];
const resources = [
  live("a", { n: 1, s: "Alpha", tags: ["x", "y"], deep: { v: [1] } }),
  live("b", { n: "1", s: "beta", tags: [] }),
  live("c", { n: 2, s: "Gamma.txt", flag: null }),
  live("d", { title: "t", state: "open" }, "Ticket", authority),
];
const matching = (where: ReadonlyArray<Condition>) => {
  const test = success(compileFilter(catalog, where));
  return ids(resources.filter(test));
};

describe("a filter over declared values", () => {
  const HOME = "https://home.example/";
  const holder = {
    ...catalogOf(
      acmePackage({
        definition: {
          imports: SET1_IMPORTS,
          beadTypes: {
            Holder: {
              properties: {
                tags: { type: "set", items: { type: "string" } },
                near: { type: "core.ref", arguments: [{ type: "any" }] },
                many: {
                  type: "array",
                  items: { type: "core.ref", arguments: [{ type: "any" }] },
                },
                open: { type: "any" },
              },
            },
          },
        },
      }),
    ),
    home: HOME,
  };
  const reference = { id: "x" };
  const held = live(
    "h",
    {
      tags: ["a", "b"],
      near: reference,
      many: [reference],
      open: [["a", "b"], reference],
    },
    "Holder",
    authority,
  );
  const holds = (condition: Condition) =>
    success(compileFilter(holder, [condition]))(held);
  const equal = (name: string, value: JsonValue): Condition => ({
    kind: "compare",
    field: field(name),
    op: "eq",
    value,
  });

  it("compares a set by its members, and open JSON as it is spelled", () => {
    expect(holds(equal("tags", ["b", "a"]))).toBe(true);
    expect(holds(equal("tags", ["b"]))).toBe(false);
    expect(holds(equal("open", [["b", "a"], reference]))).toBe(false);
  });

  it("reads an omitted, null or exact local scope as this scope", () => {
    for (const scope of [null, HOME]) {
      const spelled = { scope, ...reference };
      expect(holds(equal("near", spelled))).toBe(true);
      expect(
        holds({ kind: "contains", field: field("many"), value: spelled }),
      ).toBe(true);
      expect(holds(equal("open", [["a", "b"], spelled]))).toBe(false);
    }
    expect(
      holds(equal("near", { scope: "https://home.example", ...reference })),
    ).toBe(false);
    expect(holds(equal("near", { ...reference, rev: "r" }))).toBe(false);
  });
});

describe("a filter", () => {
  it.each<[string, Condition, ReadonlyArray<string>]>([
    [
      "JSON equality",
      { kind: "compare", field: field("n"), op: "eq", value: 1 },
      ["a"],
    ],
    [
      "structural equality",
      { kind: "compare", field: field("deep"), op: "eq", value: { v: [1] } },
      ["a"],
    ],
    [
      "inequality of present values",
      { kind: "compare", field: field("n"), op: "ne", value: 1 },
      ["b", "c"],
    ],
    [
      "membership",
      { kind: "compare", field: field("n"), op: "in", value: [2, "1"] },
      ["b", "c"],
    ],
    [
      "an order within one type",
      { kind: "compare", field: field("n"), op: "ge", value: 1 },
      ["a", "c"],
    ],
    [
      "string order by code point",
      { kind: "compare", field: field("s"), op: "lt", value: "a" },
      ["a", "c"],
    ],
    [
      "a substring",
      { kind: "matches", field: field("s"), pattern: "et", using: "substring" },
      ["b"],
    ],
    [
      "a whole-text glob",
      { kind: "matches", field: field("s"), pattern: "*.txt", using: "glob" },
      ["c"],
    ],
    [
      "a regex over the whole text",
      {
        kind: "matches",
        field: field("s"),
        pattern: ".*[Aa].*",
        using: "regex",
      },
      ["a", "b", "c"],
    ],
    [
      "no part of a text by a regex",
      { kind: "matches", field: field("s"), pattern: "[Aa]", using: "regex" },
      [],
    ],
    [
      "no missing value by inequality, and one of another kind",
      { kind: "compare", field: field("flag"), op: "ne", value: 1 },
      ["c"],
    ],
    [
      "no order across kinds",
      { kind: "compare", field: field("n"), op: "gt", value: "0" },
      ["b"],
    ],
    [
      "no exclusion from what is not a collection",
      { kind: "excludes", field: field("s"), value: "x" },
      [],
    ],
    [
      "no text in an object",
      {
        kind: "matches",
        field: field("deep"),
        pattern: "",
        using: "substring",
      },
      [],
    ],
    ["nothing through a scalar", { kind: "has", field: field("n", "0") }, []],
    ["presence of null", { kind: "has", field: field("flag") }, ["c"]],
    ["absence", { kind: "missing", field: field("tags") }, ["c", "d"]],
    [
      "an element",
      { kind: "contains", field: field("tags"), value: "y" },
      ["a"],
    ],
    [
      "any of several elements",
      { kind: "contains-any", field: field("tags"), values: ["z", "x"] },
      ["a"],
    ],
    [
      "no such element",
      { kind: "excludes", field: field("tags"), value: "y" },
      ["b"],
    ],
    [
      "an envelope member",
      { kind: "compare", field: ["id", "id"], op: "eq", value: "b" },
      ["b"],
    ],
    [
      "an installed ancestor",
      { kind: "is-type", type: { type: "Item" } },
      ["d"],
    ],
    [
      "an exact type",
      { kind: "is-type", type: { type: "Item" }, match: "exact" },
      [],
    ],
    [
      "an ad hoc type",
      { kind: "is-type", type: { type: "my/note" } },
      ["a", "b", "c"],
    ],
    [
      "negation",
      { kind: "not", condition: { kind: "has", field: field("n") } },
      ["d"],
    ],
  ])("matches %s", (_name, condition, expected) => {
    expect(matching([condition])).toStrictEqual(expected);
  });

  it("matches everything when empty and requires every condition otherwise", () => {
    expect(matching([])).toStrictEqual(["a", "b", "c", "d"]);
    expect(
      matching([
        { kind: "has", field: field("n") },
        { kind: "compare", field: field("n"), op: "gt", value: 1 },
      ]),
    ).toStrictEqual(["c"]);
  });

  it.each<[string, Condition]>([
    [
      "a malformed regex",
      { kind: "matches", field: ["id"], pattern: "(", using: "regex" },
    ],
    [
      "a backreference",
      { kind: "matches", field: ["id"], pattern: "(a)\\1", using: "regex" },
    ],
    [
      "a glob that ends in a backslash",
      {
        kind: "not",
        condition: {
          kind: "matches",
          field: ["id"],
          pattern: "a\\",
          using: "glob",
        },
      },
    ],
    [
      "an ambiguous type",
      {
        kind: "not",
        condition: { kind: "is-type", type: { type: "sys/packages/none/X" } },
      },
    ],
  ])("refuses %s before reading anything", (_name, condition) => {
    expect(
      compileFilter(catalog, [{ kind: "has", field: ["id"] }, condition]),
    ).toMatchObject({
      ok: false,
      error: { code: "invalid-parameter", stdlibReason: "malformed-query" },
    });
  });
});

it.each([[[]], [["title"]], [["Body", "n"]]])(
  "reads no condition or sort key over the path %j",
  (path) => {
    const has = { kind: "has", field: path };
    for (const condition of [has, { kind: "not", condition: has }])
      expect(filterSchema.safeParse([condition]).success).toBe(false);
    expect(sortKeySchema.safeParse({ field: path }).success).toBe(false);
  },
);

describe("a query", () => {
  const owner = { authority, type: "Ticket" };
  const tasks = [
    live("e", { title: "e" }, "Saga", authority),
    live(
      "t1",
      { title: "t1", state: "open", epic: { id: "e" } },
      owner.type,
      authority,
    ),
    live(
      "t2",
      { title: "t2", state: "closed", blocks: [{ target: { id: "t1" } }] },
      owner.type,
      authority,
    ),
    live(
      "t3",
      { title: "t3", state: "open", seeAlso: { id: "missing" } },
      owner.type,
      authority,
    ),
  ];
  const graph = referenceGraph(catalog, tasks);
  const query = (expr: QueryExpr) => {
    const test = success(
      compileQuery({ catalog, expr, edges: declaredPaths(catalog) }),
    );
    return ids(tasks.filter((resource) => test(resource, neighborsIn(graph))));
  };
  const open: QueryExpr = {
    kind: "cond",
    condition: {
      kind: "compare",
      field: field("state"),
      op: "eq",
      value: "open",
    },
  };

  it("declares every reference path an installed type holds", () => {
    expect([...declaredPaths(catalog)].toSorted()).toStrictEqual([
      "blocks",
      // Every descriptor names its definition.
      "definition",
      "depends",
      "epic",
      // A Package names the definition of each package it imports.
      "imports",
      "seeAlso",
      // Core's Alias names its target.
      "target",
    ]);
  });

  it.each<[string, QueryExpr, ReadonlyArray<string>]>([
    ["a condition", open, ["t1", "t3"]],
    ["all of none", { kind: "all", of: [] }, ["e", "t1", "t2", "t3"]],
    ["any of none", { kind: "any", of: [] }, []],
    ["a negated branch", { kind: "not", expr: open }, ["e", "t2"]],
    ["an outgoing path", { kind: "via", edge: "epic" }, ["t1"]],
    ["an incoming path", { kind: "via", edge: "epic", direction: "in" }, ["e"]],
    [
      "a path with a condition on its far end",
      { kind: "via", edge: "blocks", where: open },
      ["t2"],
    ],
    ["a path to nothing held", { kind: "via", edge: "seeAlso" }, []],
  ])("matches %s", (_name, expr, expected) => {
    expect(query(expr)).toStrictEqual(expected);
  });

  it("refuses a path no installed type declares, wherever it stands", () => {
    expect(
      compileQuery({
        catalog,
        expr: {
          kind: "any",
          of: [open, { kind: "not", expr: { kind: "via", edge: "parent" } }],
        },
        edges: declaredPaths(catalog),
      }),
    ).toMatchObject({
      ok: false,
      error: { stdlibReason: "query-capability-unsupported" },
    });
  });

  // The same tasks as an operation reads them, one at a time.
  const context = {
    catalog,
    read: (id: string) => Promise.resolve(graph.resource(id)),
    referrers: (id: string) =>
      Promise.resolve(
        graph.edges({ id, direction: "in" }).map(({ from }) => from),
      ),
  };

  it("walks breadth first, each node once at its fewest hops", async () => {
    const roots = [requireDefined(tasks[1], "t1")];
    const reach = (direction: "out" | "in" | "both", depth: number) =>
      walkGraph(context, {
        roots,
        direction,
        depth,
        edgeTypes: undefined,
        maximum: 100,
      });
    expect(
      (await reach("out", 5)).nodes.map(({ resource, depth }) => [
        resource.id.id,
        depth,
      ]),
    ).toStrictEqual([
      ["t1", 0],
      ["e", 1],
    ]);
    const both = await reach("both", 1);
    expect(both.nodes.map(({ resource }) => resource.id.id)).toStrictEqual([
      "t1",
      "e",
      "t2",
    ]);
    expect(
      both.edges.map(({ from, to, type }) => [from, to, type]),
    ).toStrictEqual([
      ["t1", "e", "epic"],
      ["t2", "t1", "blocks"],
    ]);
    expect((await reach("both", 0)).nodes).toHaveLength(1);
    expect(
      (
        await walkGraph(context, {
          roots,
          direction: "both",
          depth: 3,
          edgeTypes: ["epic"],
          maximum: 100,
        })
      ).nodes,
    ).toHaveLength(2);
  });

  it("stops at the first node past its maximum", async () => {
    const read: string[] = [];
    const { nodes } = await walkGraph(
      {
        ...context,
        read: (id) => {
          read.push(id);
          return context.read(id);
        },
      },
      {
        roots: [requireDefined(tasks[2], "t2")],
        direction: "out",
        depth: 5,
        edgeTypes: undefined,
        maximum: 1,
      },
    );
    expect(nodes).toHaveLength(2);
    expect(read).toHaveLength(1);
  });

  it("rules out only types that no match has", () => {
    const named = fc.record({
      kind: fc.constant("is-type" as const),
      type: fc.constantFrom(
        { type: "my/note" },
        { type: "Ticket", authority },
        { type: "Ticket" },
        { type: "Bead", authority: MODEL },
        { type: "absent" },
      ),
      match: fc.constantFrom("exact" as const, "is-a" as const),
    });
    const titled = fc.constant({
      kind: "has" as const,
      field: field("title"),
    });
    const { expr } = fc.letrec<{ expr: QueryExpr }>((tie) => ({
      expr: fc.oneof(
        { maxDepth: 4 },
        fc.record({
          kind: fc.constant("cond" as const),
          condition: fc.oneof(named, titled),
        }),
        fc.record({
          kind: fc.constantFrom("all" as const, "any" as const),
          of: fc.array(tie("expr"), { maxLength: 3 }),
        }),
        fc.record({ kind: fc.constant("not" as const), expr: tie("expr") }),
      ),
    }));
    fc.assert(
      fc.property(expr, (where) => {
        const test = success(
          compileQuery({ catalog, expr: where, edges: new Set() }),
        );
        const types = candidateTypes(catalog, where);
        const all = [...resources, ...tasks];
        const kept = all.filter(
          ({ type, authority: holder }) =>
            types === undefined ||
            types.has(
              typeKey({
                type,
                ...(holder === undefined ? {} : { authority: holder }),
              }),
            ),
        );
        const matches = (from: ReadonlyArray<LiveResource>) =>
          ids(from.filter((resource) => test(resource, () => [])));
        expect(matches(kept)).toStrictEqual(matches(all));
      }),
      { numRuns: propertyRuns({ ci: 300, local: 500 }) },
    );
  });
});

describe("sorting and ranking", () => {
  it("orders by keys across JSON types, then by ID in code point order", () => {
    const mixed = [
      live("\u{10000}", { k: 1 }),
      live("\uE000", { k: 1 }),
      live("str", { k: "a" }),
      live("nul", { k: null }),
      live("obj", { k: {} }),
      live("no", {}),
      live("tru", { k: true }),
    ];
    const by = (direction: SortKey["direction"]) =>
      ids(sortResources(mixed, [{ field: field("k"), direction }]));
    expect(by("asc")).toStrictEqual([
      "no",
      "obj",
      "nul",
      "tru",
      "\uE000",
      "\u{10000}",
      "str",
    ]);
    expect(by("desc")).toStrictEqual([
      "str",
      "\uE000",
      "\u{10000}",
      "tru",
      "nul",
      "no",
      "obj",
    ]);
  });

  it("sorts without keys by ID in code point order, whatever the input order", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(
          fc.string({ unit: "grapheme", minLength: 1 }).filter(isNameSegment),
        ),
        (names) => {
          const sorted = ids(
            sortResources(
              names.map((name) => live(name, {})),
              [],
            ),
          );
          expect(sorted).toStrictEqual(names.toSorted(compareCodePoints));
        },
      ),
      { numRuns: propertyRuns({ ci: 100, local: 300 }) },
    );
  });

  it("ranks rarer and denser terms higher, finds substrings, and quotes the match", () => {
    const corpus = [
      live("common", { text: "the policy and the policy" }),
      live("rare", { text: "retention policy" }),
      live("none", { text: "unrelated" }),
      live("nested", {
        a: [{ b: "a retention note about something else entirely" }],
      }),
    ];
    const hits = rank(corpus, "Retention");
    expect(hits.map(({ resource }) => resource.id.id)).toStrictEqual([
      "rare",
      "nested",
    ]);
    expect(
      rank(corpus, "polic").map(({ resource }) => resource.id.id),
    ).toStrictEqual(["common", "rare"]);
    const long = live("long", {
      text: `${"x ".repeat(100)}needle${" y".repeat(100)}`,
    });
    const [hit] = rank([long], "needle");
    expect(hit?.snippet).toMatch(/^….*needle.*…$/u);
    expect(rank(corpus, "")).toStrictEqual([]);
  });
});
