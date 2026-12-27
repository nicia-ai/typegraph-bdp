import fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  type JsonValue,
  jsonValueSchema,
  type Metadata,
} from "../../src/contracts.ts";
import {
  type BeadSchema,
  beadSchemaSchema,
  type RecordSchema,
} from "../../src/contracts/model.ts";
import { applyEdit, type Author } from "../../src/domain/edits.ts";
import {
  decodePointer,
  encodePointer,
  valueAt,
} from "../../src/domain/json.ts";
import { applyPatch } from "../../src/domain/json-patch.ts";
import type { Schemas } from "../../src/domain/packages/schemas.ts";
import { jsonOf } from "./http-fixture.ts";
import { propertyRuns } from "./property-budget.ts";

const link = (): RecordSchema => ({
  kind: "record",
  open: false,
  properties: [
    {
      name: "source",
      type: { kind: "ref" },
      required: true,
      access: "computed",
    },
    { name: "target", type: { kind: "ref" }, required: true },
  ],
});
const schemas: Schemas = {
  named: ({ id }) => {
    throw new TypeError(`Nothing is named ${id.memberName}`);
  },
  link,
  body: () => undefined,
};
const OPEN: BeadSchema = { kind: "any" };

describe("a JSON Patch", () => {
  const nested = {
    list: [1, 2, 3],
    map: { "a/b": 1, "m~n": 2, "": 3, __proto__x: 4 },
  };

  it.each([
    ["add", "/list/1", 9, { ...nested, list: [1, 9, 2, 3] }],
    ["add", "/list/-", 9, { ...nested, list: [1, 2, 3, 9] }],
    ["add", "/list/3", 9, { ...nested, list: [1, 2, 3, 9] }],
    ["replace", "/list/2", 9, { ...nested, list: [1, 2, 9] }],
    ["replace", "", 9, 9],
    ["add", "/map/a~1b", 9, { ...nested, map: { ...nested.map, "a/b": 9 } }],
    ["add", "/map/m~0n", 9, { ...nested, map: { ...nested.map, "m~n": 9 } }],
    ["add", "/map/", 9, { ...nested, map: { ...nested.map, "": 9 } }],
  ] as const)("applies %s at %j", (op, path, value, expected) => {
    expect(applyPatch(nested, [{ op, path, value }])).toStrictEqual({
      ok: true,
      value: expected,
    });
  });

  it.each([
    [{ op: "add", path: "/list/4", value: 0 }],
    [{ op: "add", path: "/list/01", value: 0 }],
    [{ op: "replace", path: "/list/-", value: 0 }],
    [{ op: "replace", path: "/none", value: 0 }],
    [{ op: "remove", path: "/none" }],
    [{ op: "remove", path: "" }],
    [{ op: "add", path: "/none/deep", value: 0 }],
    [{ op: "add", path: "/list/0/deep", value: 0 }],
    [{ op: "copy", from: "/none", path: "/x" }],
    [{ op: "move", from: "/map", path: "/map/a" }],
  ] as const)("refuses %j", (operation) => {
    expect(applyPatch(nested, [operation])).toMatchObject({
      ok: false,
      error: { code: "validation-failed" },
    });
  });

  it("applies all operations or none, and tests by JSON value", () => {
    const before = JSON.stringify(nested);
    expect(
      applyPatch(nested, [
        { op: "remove", path: "/list" },
        { op: "test", path: "/map/a~1b", value: "1" },
      ]),
    ).toMatchObject({ ok: false, error: { code: "precondition-failed" } });
    expect(JSON.stringify(nested)).toBe(before);
    expect(
      applyPatch({ a: { x: 1, y: [2] } }, [
        { op: "test", path: "/a", value: { y: [2], x: 1 } },
        { op: "move", from: "/a/y", path: "/b" },
        { op: "copy", from: "/b/0", path: "/a/x" },
      ]),
    ).toStrictEqual({ ok: true, value: { a: { x: 2 }, b: [2] } });
  });

  it("keeps opaque member names as own members, and round-trips every pointer", () => {
    const added = applyPatch({}, [
      { op: "add", path: "/__proto__", value: { polluted: true } },
    ]);
    expect(added).toMatchObject({ ok: true });
    const polluting = added.ok ? added.value : undefined;
    expect(
      typeof polluting === "object" &&
        polluting !== null &&
        Object.hasOwn(polluting, "__proto__"),
    ).toBe(true);
    expect(Object.hasOwn(Object.prototype, "polluted")).toBe(false);
    fc.assert(
      fc.property(fc.array(fc.string()), fc.jsonValue(), (path, held) => {
        expect(decodePointer(encodePointer(path))).toStrictEqual(path);
        const value = jsonOf(JSON.stringify(held), jsonValueSchema);
        const document = path.reduceRight<JsonValue>(
          (inner, key) => Object.fromEntries([[key, inner]]),
          value,
        );
        expect(valueAt(document, path)).toStrictEqual(value);
        const again = applyPatch(document, [
          { op: "replace", path: encodePointer(path), value },
        ]);
        expect(again).toStrictEqual({ ok: true, value: document });
      }),
      { numRuns: propertyRuns({ ci: 100, local: 300 }) },
    );
  });
});

describe("an edit", () => {
  const schema = beadSchemaSchema.parse({
    kind: "record",
    open: false,
    properties: [
      { name: "title", type: { kind: "scalar", of: "string" }, required: true },
      {
        name: "closedAt",
        type: { kind: "scalar", of: "string" },
        required: false,
        access: "readonly",
      },
      {
        name: "nested",
        required: false,
        type: {
          kind: "record",
          open: true,
          properties: [
            {
              name: "stamp",
              type: { kind: "any" },
              required: false,
              access: "readonly",
            },
          ],
        },
      },
      {
        name: "blocks",
        required: false,
        type: {
          kind: "array",
          element: {
            kind: "link",
            relationship: { authority: "urn:x", memberName: "Blocks" },
            compact: false,
          },
        },
      },
    ],
  });
  const stored = {
    title: "Old",
    closedAt: "2026-12-20",
    nested: { stamp: 1, note: "kept" },
    blocks: [{ source: { id: "a" }, target: { id: "b" } }],
  };
  const edit = (
    change: Parameters<typeof applyEdit>[0]["edit"],
    author: Author = "caller",
  ) =>
    applyEdit({
      edit: change,
      current: stored,
      absentMerges: false,
      schema,
      schemas,
      author,
    });
  const protectedMember = {
    ok: false,
    error: { code: "validation-failed", detail: /written only by/u },
  } as const;

  it("replaces, merges whole top-level members and keeps null as a value", () => {
    expect(
      applyEdit({
        edit: { kind: "merge", value: { a: { z: 1 }, b: null } },
        current: { a: { x: 1, y: 2 }, b: 1, c: 3 },
        absentMerges: false,
        schema: OPEN,
        schemas,
        author: "caller",
      }),
    ).toStrictEqual({ ok: true, value: { a: { z: 1 }, b: null, c: 3 } });
    expect(
      applyEdit({
        edit: { kind: "merge", value: { a: 1 } },
        current: [1],
        absentMerges: true,
        schema: OPEN,
        schemas,
        author: "caller",
      }),
    ).toMatchObject({ ok: false, error: { code: "validation-failed" } });
  });

  it("merges into an absent value only where one may start empty", () => {
    const absent = (absentMerges: boolean) =>
      applyEdit({
        edit: { kind: "merge", value: { a: 1 } },
        current: undefined,
        absentMerges,
        schema: OPEN,
        schemas,
        author: "caller",
      });
    expect(absent(true)).toStrictEqual({ ok: true, value: { a: 1 } });
    expect(absent(false)).toMatchObject({ ok: false });
  });

  it("puts back the service's members an edit leaves out", () => {
    expect(
      edit({ kind: "replace", value: { title: "New", nested: { note: "x" } } }),
    ).toStrictEqual({
      ok: true,
      value: {
        title: "New",
        nested: { note: "x", stamp: 1 },
        closedAt: "2026-12-20",
      },
    });
    expect(
      edit({
        kind: "jsonpatch",
        operations: [{ op: "replace", path: "/title", value: "New" }],
      }),
    ).toStrictEqual({ ok: true, value: { ...stored, title: "New" } });
  });

  it.each([
    [
      "replace",
      {
        kind: "replace",
        value: { title: "x", closedAt: "y", nested: { note: "x" } },
      },
    ],
    ["nested merge", { kind: "merge", value: { nested: { stamp: 2 } } }],
    [
      "a new link's source",
      {
        kind: "merge",
        value: { blocks: [{ source: { id: "z" }, target: { id: "b" } }] },
      },
    ],
    [
      "a patched member",
      {
        kind: "jsonpatch",
        operations: [{ op: "replace", path: "/closedAt", value: "y" }],
      },
    ],
    [
      "a removed member",
      {
        kind: "jsonpatch",
        operations: [{ op: "remove", path: "/nested/stamp" }],
      },
    ],
    [
      "a moved member",
      {
        kind: "jsonpatch",
        operations: [{ op: "move", from: "/closedAt", path: "/title" }],
      },
    ],
    [
      "a patched container",
      {
        kind: "jsonpatch",
        operations: [{ op: "replace", path: "/nested", value: { stamp: 2 } }],
      },
    ],
    [
      "a link source inside a collection",
      {
        kind: "jsonpatch",
        operations: [
          { op: "replace", path: "/blocks/0/source/id", value: "z" },
        ],
      },
    ],
  ] as const)("refuses a caller who assigns one by %s", (_name, change) => {
    const result = edit(change);
    expect(result).toMatchObject({
      ok: false,
      error: { code: protectedMember.error.code },
    });
    expect(result.ok ? "" : result.error.detail).toMatch(
      protectedMember.error.detail,
    );
    // The service makes the same change freely.
    expect(edit(change, "implementation")).toMatchObject({ ok: true });
  });

  it("takes the owner's replacement as the whole value", () => {
    const value = { title: "New", nested: { note: "x" } };
    expect(edit({ kind: "replace", value }, "owner")).toStrictEqual({
      ok: true,
      value,
    });
    expect(edit({ kind: "replace", value }, "implementation")).toMatchObject({
      value: { closedAt: "2026-12-20" },
    });
  });

  it("accepts a collection that carries a stored link along unchanged", () => {
    expect(
      edit({
        kind: "merge",
        value: { blocks: [...stored.blocks, { target: { id: "c" } }] },
      }),
    ).toMatchObject({
      ok: true,
      value: { blocks: [...stored.blocks, { target: { id: "c" } }] },
    });
  });
});

// A member only the service writes, in one alternative of a value, beside
// another that leaves the same name to the caller.
describe("an edit of a value written as one alternative", () => {
  const TEXT = { kind: "scalar", of: "string" } as const;
  const alternative = (kind: string, access?: "readonly") => ({
    kind: "record",
    open: false,
    properties: [
      { name: "kind", type: { kind: "literal", value: kind }, required: true },
      { name: "note", type: TEXT, required: false },
      {
        name: "stamp",
        type: TEXT,
        required: false,
        ...(access === undefined ? {} : { access }),
      },
    ],
  });
  const payload = ({
    properties,
    ...record
  }: ReturnType<typeof alternative>) => ({
    ...record,
    properties: properties.slice(1),
  });
  const UNION = {
    kind: "union",
    options: [alternative("open"), alternative("sealed", "readonly")],
  };
  const TAGGED = {
    kind: "d-u",
    arms: [
      { tag: "open", payload: payload(alternative("open")) },
      { tag: "sealed", payload: payload(alternative("sealed", "readonly")) },
    ],
  };
  const holding = (type: object): BeadSchema =>
    beadSchemaSchema.parse({
      kind: "record",
      open: false,
      properties: [
        { name: "held", type, required: false },
        {
          name: "list",
          type: { kind: "array", element: type },
          required: false,
        },
      ],
    });
  const sealed = { kind: "sealed", note: "n", stamp: "service" };
  const open = { kind: "open", note: "n", stamp: "caller" };
  const refused = { ok: false, error: { code: "validation-failed" } } as const;

  describe.each([
    ["a union", holding(UNION)],
    ["a tagged union", holding(TAGGED)],
  ])("in %s", (_name, schema) => {
    const edit = (
      current: JsonValue,
      change: Parameters<typeof applyEdit>[0]["edit"],
    ) =>
      applyEdit({
        edit: change,
        current,
        absentMerges: false,
        schema,
        schemas,
        author: "caller",
      });
    const patch = (
      current: JsonValue,
      ...operations: Extract<
        Parameters<typeof applyEdit>[0]["edit"],
        { kind: "jsonpatch" }
      >["operations"]
    ) => edit(current, { kind: "jsonpatch", operations });

    it.each<[string, Metadata]>([
      ["a value", { held: { ...sealed, stamp: "forged" } }],
      ["an element", { list: [{ ...sealed, stamp: "forged" }] }],
    ])("lets no caller assign the service's member in %s", (_place, value) => {
      expect(edit({}, { kind: "replace", value })).toMatchObject(refused);
      expect(edit({}, { kind: "merge", value })).toMatchObject(refused);
    });

    it("keeps what the service wrote and leaves the other alternative alone", () => {
      expect(
        edit(
          { held: sealed },
          { kind: "replace", value: { held: { kind: "sealed", note: "new" } } },
        ),
      ).toStrictEqual({
        ok: true,
        value: { held: { ...sealed, note: "new" } },
      });
      expect(
        patch(
          { held: open },
          { op: "replace", path: "/held/stamp", value: "b" },
        ),
      ).toStrictEqual({ ok: true, value: { held: { ...open, stamp: "b" } } });
      expect(
        patch(
          { held: sealed },
          { op: "replace", path: "/held/stamp", value: "b" },
        ),
      ).toMatchObject(refused);
    });

    it("turns no caller's value into the service's, nor back", () => {
      const as = (kind: string) =>
        ({ op: "replace", path: "/held/kind", value: kind }) as const;
      expect(patch({ held: open }, as("sealed"))).toMatchObject(refused);
      expect(patch({ held: sealed }, as("open"))).toMatchObject(refused);
    });

    it("lets elements move and be edited beside the service's member", () => {
      const other = { ...sealed, stamp: "second" };
      expect(
        patch(
          { list: [sealed, other] },
          { op: "remove", path: "/list/0" },
          { op: "replace", path: "/list/0/note", value: "moved" },
        ),
      ).toStrictEqual({
        ok: true,
        value: { list: [{ ...other, note: "moved" }] },
      });
    });
  });
});
