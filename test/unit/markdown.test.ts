import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  type JsonValue,
  jsonValueSchema,
  type Metadata,
  metadataSchema,
} from "../../src/contracts.ts";
import {
  type BeadSchema,
  type RecordSchema,
} from "../../src/contracts/model.ts";
import { withMember } from "../../src/domain/json.ts";
import {
  escapeInline,
  renderResource,
  renderResourceRow,
  renderValue,
} from "../../src/domain/markdown.ts";
import type { Schemas } from "../../src/domain/packages/schemas.ts";
import { presentSuccess } from "../../src/domain/presentation.ts";
import { localUrl, referenceUrl } from "../../src/domain/resource-url.ts";
import { requireDefined } from "../../src/result.ts";
import { catalogOf, trackerPackage } from "./host-package.ts";
import { frontMatterOf, jsonOf } from "./http-fixture.ts";
import { propertyRuns } from "./property-budget.ts";

const BASE = "https://bdp.example/scopes/s/";
const schemas: Schemas = {
  named: ({ id }) => {
    throw new TypeError(`Nothing is named ${id.memberName}`);
  },
  link: () => ({
    kind: "record",
    open: false,
    properties: [
      { name: "target", type: { kind: "ref" }, required: true },
      { name: "why", type: { kind: "scalar", of: "string" }, required: false },
    ],
  }),
  body: () => undefined,
};
const TEXT = { kind: "scalar", of: "string" } as const;
const record = (
  presentation: Partial<RecordSchema>,
  properties: RecordSchema["properties"] = [
    { name: "title", type: TEXT, required: false },
    { name: "notes", type: TEXT, required: false },
    { name: "count", type: { kind: "scalar", of: "number" }, required: false },
    { name: "owner", type: { kind: "ref" }, required: false },
  ],
): RecordSchema => ({
  kind: "record",
  open: true,
  properties,
  ...presentation,
});
const rendered = (schema: BeadSchema, value: JsonValue): string =>
  renderValue({ schema, value, base: BASE, schemas });
const resourceView = (schema: RecordSchema, representation: Metadata): string =>
  renderResource({ record: schema, representation, base: BASE, schemas });

const controlSchema = z.looseObject({
  $bdp: z
    .looseObject({
      bodyProperty: z.string().optional(),
      bodyOmitted: z.boolean().optional(),
      body: jsonValueSchema.optional(),
      fields: metadataSchema.default({}),
    })
    .default({ fields: {} }),
});

// Reads a resource's document as Model says to: the envelope from the control
// mapping, and the body from everything beside it and after it.
function reconstructed(text: string): unknown {
  const [whole = "", json = ""] = /^---\n(.*?)\n---\n/su.exec(text) ?? [];
  const { $bdp, type, ...inline } = jsonOf(json, controlSchema);
  const { bodyProperty, bodyOmitted, body, fields, ...envelope } = $bdp;
  const members = metadataSchema.parse({ ...inline, ...fields });
  return {
    ...envelope,
    type,
    ...(bodyOmitted === true ? {}
    : body !== undefined ? { body }
    : {
        body:
          bodyProperty === undefined ? members : (
            withMember(members, bodyProperty, text.slice(whole.length))
          ),
      }),
  };
}

describe("the Markdown view of a body", () => {
  it("moves the one body out of the front matter and writes it verbatim", () => {
    const notes = " lead\n---\n\n- item \n\n";
    const text = rendered(record({ title: "title", body: "notes" }), {
      count: 2,
      notes,
      title: "T",
    });
    expect(text).toBe(
      `---\n${JSON.stringify({ count: 2, title: "T", $bdp: { bodyProperty: "notes" } }, undefined, 2)}\n---\n${notes}`,
    );
  });

  it("puts a resource's body members on top and its envelope under the control mapping", () => {
    const representation = {
      id: { id: "a", rev: "r" },
      type: "note",
      body: { notes: "N", count: 1 },
    };
    const text = resourceView(record({ body: "notes" }), representation);
    expect(frontMatterOf(text)).toStrictEqual({
      type: "note",
      count: 1,
      $bdp: { id: representation.id, bodyProperty: "notes" },
    });
    expect(reconstructed(text)).toStrictEqual(representation);
  });

  it("tells a body left out from one that is no record", () => {
    const envelope = { id: { id: "a" }, type: "note" };
    for (const representation of [
      envelope,
      { ...envelope, body: null, retired: true },
      { ...envelope, body: [1] },
      { ...envelope, body: { type: "mine", $bdp: 1 } },
    ])
      expect(
        reconstructed(resourceView(record({}), representation)),
      ).toStrictEqual(representation);
  });

  it("gives back any resource it was given, whatever its names and body", () => {
    fc.assert(
      fc.property(
        // Names front matter reserves, and arbitrary ones.
        fc.oneof(
          fc.constantFrom("type", "$bdp", "fields", "body", "id"),
          fc.string({ minLength: 1 }).filter((name) => name !== "__proto__"),
        ),
        fc.string(),
        fc.dictionary(
          fc.string().filter((name) => name !== "__proto__"),
          fc.jsonValue(),
        ),
        (name, body, others) => {
          const value = metadataSchema.parse(
            jsonOf(JSON.stringify({ ...others, [name]: body }), z.unknown()),
          );
          const schema = record({ body: name }, [
            { name, type: TEXT, required: true },
          ]);
          const representation = { id: { id: "a" }, type: "note", body: value };
          expect(reconstructed(resourceView(schema, representation))).toEqual(
            representation,
          );
        },
      ),
      { numRuns: propertyRuns({ ci: 500, local: 100 }) },
    );
  });

  it("leaves every selected value in front matter that has no body to extract", () => {
    const value = {
      title: "A *title*\nacross lines",
      count: 1,
      notes: null,
      owner: { id: "people/a b", rev: "r 1" },
      list: ["x", 1, null, { y: "z" }],
    };
    const text = rendered(
      record({ title: "title", body: "notes", show: ["count", "owner"] }),
      value,
    );
    expect(frontMatterOf(text)).toStrictEqual(value);
    expect(text.split("\n---\n\n")[1]).toBe(
      `# A \\*title\\* across lines\n\n- count: 1\n- owner: [people\\/a b](${BASE}people/a%20b?revision=r%201)\n`,
    );
  });

  it("lists rows by their list fields, linking a representation's title", () => {
    const schema = record({
      title: "title",
      list: ["title", "count", "owner"],
    });
    expect(
      renderResourceRow({
        schema,
        id: "a/-/b",
        body: {
          title: "Ship [it]",
          count: 3,
          owner: { id: "p", scope: "urn:elsewhere" },
        },
        base: BASE,
        schemas,
      }),
    ).toBe(`[Ship \\[it\\]](${BASE}a/%2D/b) · count: 3 · owner: p`);
    expect(
      renderResourceRow({
        schema: record({}),
        id: "plain",
        body: {},
        base: BASE,
        schemas,
      }),
    ).toBe(`[plain](${BASE}plain) · {}`);
  });

  it("renders links in nested collections and a link's own record", () => {
    const schema: BeadSchema = {
      kind: "record",
      open: false,
      properties: [
        {
          name: "links",
          required: true,
          type: {
            kind: "array",
            element: {
              kind: "link",
              relationship: { authority: "urn:x", memberName: "R" },
              compact: false,
            },
          },
        },
      ],
    };
    expect(
      rendered(schema, { links: [{ target: { id: "x" }, why: "w" }] }),
    ).toContain(`- links: target: [x](${BASE}x) · why: w\n`);
  });

  it("presents a sequence of representations as one bullet each", () => {
    const catalog = catalogOf(trackerPackage());
    const value = [
      {
        id: { id: "t" },
        type: "Ticket",
        authority: requireDefined(
          trackerPackage().distribution.authority,
          "tracker authority",
        ),
        body: { title: "T", state: "open" },
      },
      { id: { id: "n" }, type: "note", body: { a: 1 } },
    ];
    const schema: BeadSchema = {
      kind: "array",
      element: { kind: "rep", body: { kind: "any" } },
    };
    const text = presentSuccess({ catalog, base: BASE }, schema, value);
    expect(frontMatterOf(text)).toStrictEqual(value);
    expect(text).toContain(
      `\n---\n\n- [T](${BASE}t) · state: open\n- [n](${BASE}n) · a: 1\n`,
    );
    expect(presentSuccess({ catalog, base: BASE }, schema, [])).toBe(
      "---\n[]\n---\n",
    );
  });
});

describe("a reference address", () => {
  it.each([
    [{ id: "a/b c" }, `${BASE}a/b%20c`],
    [{ id: "a", rev: "r&1" }, `${BASE}a?revision=r%261`],
    [{ id: "-/x" }, `${BASE}%2D/x`],
    [
      { scope: "https://other.example/m", id: "a" },
      "https://other.example/m/a",
    ],
    [{ scope: "uri", id: "https://site.example/p" }, "https://site.example/p"],
    [{ scope: "uri", id: "javascript:alert(1)" }, undefined],
    [{ scope: "uri", id: "https://user:pw@site.example/" }, undefined],
    [{ scope: "urn:x", id: "a" }, undefined],
  ])("reads %j at %s", (reference, expected) => {
    expect(referenceUrl(BASE, reference)).toBe(expected);
  });

  it("escapes every ASCII punctuation character and collapses line breaks", () => {
    expect(escapeInline("a\r\n\nb\u2028c!#*_[]")).toBe(
      "a b c\\!\\#\\*\\_\\[\\]",
    );
    expect(localUrl(BASE, "a?b#c")).toBe(`${BASE}a%3Fb%23c`);
  });
});
