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
  beadSchemaSchema,
  type RecordSchema,
} from "../../src/contracts/model.ts";
import { withMember } from "../../src/domain/json.ts";
import {
  BODY_PROPERTY,
  escapeInline,
  renderDocument,
  renderResourceRow,
} from "../../src/domain/markdown.ts";
import { presentSuccess } from "../../src/domain/presentation.ts";
import { localUrl, referenceUrl } from "../../src/domain/resource-url.ts";
import { requireDefined } from "../../src/result.ts";
import { catalogOf, trackerPackage } from "./host-package.ts";
import { frontMatterOf, jsonOf } from "./http-fixture.ts";
import { propertyRuns } from "./property-budget.ts";

const BASE = "https://bdp.example/scopes/s/";
const relationships = (): RecordSchema => ({
  kind: "record",
  open: false,
  properties: [
    { name: "target", type: { kind: "ref" }, required: true },
    { name: "why", type: { kind: "scalar", of: "string" }, required: false },
  ],
});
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
const document = (schema: BeadSchema, value: JsonValue, envelope?: Metadata) =>
  renderDocument({
    schema,
    value,
    base: BASE,
    relationships,
    ...(envelope === undefined ? {} : { envelope }),
  });
const rendered = (...args: Parameters<typeof document>): string =>
  requireDefined(document(...args), "A value Markdown cannot hold");

// Reads a document as Model says to: the front matter, with everything after
// it put back where the pointer says.
function reconstructed(text: string): unknown {
  const [whole = "", json = ""] = /^---\n(.*?)\n---\n/su.exec(text) ?? [];
  const { [BODY_PROPERTY]: pointer, ...value } = jsonOf(
    json,
    z.record(z.string(), jsonValueSchema),
  );
  if (typeof pointer !== "string") return value;
  const path = pointer
    .slice(1)
    .split("/")
    .map((name) => name.replaceAll("~1", "/").replaceAll("~0", "~"));
  const restore = (
    parent: Metadata,
    [name = "", ...rest]: string[],
  ): Metadata =>
    withMember(
      parent,
      name,
      rest.length === 0 ?
        text.slice(whole.length)
      : restore(metadataSchema.parse(parent[name]), rest),
    );
  return restore(value, path);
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
      `---\n${JSON.stringify({ [BODY_PROPERTY]: "/notes", count: 2, title: "T" }, undefined, 2)}\n---\n${notes}`,
    );
  });

  it("keeps the envelope of a resource around its extracted body", () => {
    const envelope = { id: { id: "a", rev: "r" }, body: { notes: "N" } };
    const text = rendered(record({ body: "notes" }), envelope.body, envelope);
    expect(frontMatterOf(text)).toStrictEqual({
      [BODY_PROPERTY]: "/body/notes",
      id: envelope.id,
      body: {},
    });
    expect(reconstructed(text)).toStrictEqual(envelope);
  });

  it("gives back any value it was given, whatever its names and body", () => {
    fc.assert(
      fc.property(
        // Names built from what a JSON Pointer escapes, and arbitrary ones.
        fc.oneof(
          fc.string({
            unit: fc.constantFrom("~", "/", "0", "1"),
            minLength: 1,
          }),
          fc.string({ minLength: 1 }).filter((name) => name !== "__proto__"),
        ),
        fc.string(),
        fc.dictionary(fc.string(), fc.jsonValue()),
        (name, body, others) => {
          const value = metadataSchema.parse(
            jsonOf(JSON.stringify({ ...others, [name]: body }), z.unknown()),
          );
          const schema = record({ body: name }, [
            { name, type: TEXT, required: true },
          ]);
          const envelope = { id: { id: "a" }, body: value };
          expect(reconstructed(rendered(schema, value, envelope))).toEqual(
            envelope,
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

  it("refuses a value whose own member would read as the pointer", () => {
    expect(document(record({}), { [BODY_PROPERTY]: "mine" })).toBeUndefined();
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
    const text = presentSuccess({ catalog, base: BASE }, schema, value) ?? "";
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
