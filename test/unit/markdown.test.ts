import { describe, expect, it } from "vitest";
import YAML from "yaml";

import type { JsonValue } from "../../src/contracts.ts";
import {
  type BeadSchema,
  beadSchemaSchema,
  type RecordSchema,
} from "../../src/contracts/model.ts";
import {
  escapeInline,
  renderDocument,
  renderResourceRow,
} from "../../src/domain/markdown.ts";
import { presentSuccess } from "../../src/domain/presentation.ts";
import { localUrl, referenceUrl } from "../../src/domain/resource-url.ts";
import { catalogOf, trackerPackage } from "./host-package.ts";

const BASE = "https://bdp.example/scopes/s/";
const relationships = (): RecordSchema => ({
  kind: "record",
  open: false,
  properties: [
    { name: "target", type: { kind: "ref" }, required: true },
    { name: "why", type: { kind: "scalar", of: "string" }, required: false },
  ],
});
const text = { kind: "scalar", of: "string" } as const;
const record = (
  presentation: Partial<RecordSchema>,
  properties: RecordSchema["properties"] = [
    { name: "title", type: text, required: false },
    { name: "notes", type: text, required: false },
    { name: "count", type: { kind: "scalar", of: "number" }, required: false },
    { name: "owner", type: { kind: "ref" }, required: false },
  ],
): RecordSchema => ({
  kind: "record",
  open: true,
  properties,
  ...presentation,
});
const document = (schema: BeadSchema, value: JsonValue) =>
  renderDocument({ schema, value, base: BASE, relationships });
const frontMatter = (rendered: string): unknown =>
  YAML.parse(rendered.split("---\n")[1] ?? "");

describe("the Markdown view of a body", () => {
  it("puts the title first and the body after its heading, never in front matter", () => {
    const rendered = document(record({ title: "title", body: "notes" }), {
      count: 2,
      notes: "Line one.\n\n- item",
      title: "A *title*\nacross lines",
      zeta: "open",
      alpha: true,
    });
    expect(rendered).toBe(
      [
        "---",
        'title: "A *title*\\nacross lines"',
        "count: 2",
        "alpha: true",
        "zeta: open",
        "---",
        "# A \\*title\\* across lines",
        "",
        "Line one.",
        "",
        "- item",
        "",
      ].join("\n"),
    );
  });

  it("writes front matter that YAML reads back as the same values", () => {
    const value = {
      title: "",
      count: 1,
      yes: "yes",
      number: "12",
      nothing: null,
      spaced: " lead",
      colon: "a: b",
      list: ["x", 1, null, { y: "z" }],
      owner: { id: "people/a b", rev: "r 1" },
    };
    const parsed = frontMatter(document(record({ title: "title" }), value));
    expect(parsed).toStrictEqual({
      ...value,
      owner: `[people\\/a b](${BASE}people/a%20b?revision=r%201)`,
    });
  });

  it("selects only the declared fields, and an empty selection leaves an empty mapping", () => {
    const value = { title: "T", count: 1, notes: "N" };
    expect(document(record({ show: ["count"] }), value)).toBe(
      "---\ncount: 1\n---\n",
    );
    expect(document(record({ show: [], body: "notes" }), value)).toBe(
      "---\n{}\n---\nN\n",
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
        relationships,
      }),
    ).toBe(`[Ship \\[it\\]](${BASE}a/%2D/b) · count: 3 · owner: p`);
    expect(
      renderResourceRow({
        schema: record({}),
        id: "plain",
        body: {},
        base: BASE,
        relationships,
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
              relationship: { type: "R" },
              compact: false,
            },
          },
        },
      ],
    };
    expect(
      frontMatter(
        document(schema, { links: [{ target: { id: "x" }, why: "w" }] }),
      ),
    ).toStrictEqual({ links: [{ target: `[x](${BASE}x)`, why: "w" }] });
  });

  it("presents a sequence of representations as one bullet each", () => {
    const catalog = catalogOf(trackerPackage());
    const value = [
      {
        id: { id: "t" },
        type: "Ticket",
        authority: trackerPackage().distribution.authority,
        body: { title: "T", state: "open" },
      },
      { id: { id: "n" }, type: "note", body: { a: 1 } },
    ];
    const schema = beadSchemaSchema.parse({
      kind: "array",
      element: {
        kind: "record",
        open: true,
        properties: ["id", "type", "body"].map((name) => ({
          name,
          type: { kind: "any" },
          required: true,
        })),
      },
    });
    expect(presentSuccess({ catalog, base: BASE }, schema, value)).toBe(
      `- [T](${BASE}t) · state: open\n- [n](${BASE}n) · a: 1\n`,
    );
    expect(presentSuccess({ catalog, base: BASE }, schema, [])).toBe("");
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
