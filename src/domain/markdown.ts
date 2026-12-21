import {
  type JsonValue,
  type Metadata,
  resourceRefSchema,
} from "../contracts.ts";
import type { BeadSchema, RecordSchema, TypeRef } from "../contracts/model.ts";
import { assertNever } from "../result.ts";
import { compareCodePoints } from "./compare.ts";
import { isJsonArray, isJsonObject, memberOf } from "./json.ts";
import { localUrl, referenceUrl } from "./resource-url.ts";

// The Model package's read-only Markdown view of a value, selected and labeled
// by the presentation its schema declares.

export type Rendering = Readonly<{
  // The public service base every local link resolves against.
  base: string;
  relationships: (type: TypeRef) => RecordSchema;
}>;

type Field = Readonly<{ name: string; value: JsonValue; schema: BeadSchema }>;

const ANY: BeadSchema = { kind: "any" };

export const escapeInline = (text: string): string =>
  text
    .replaceAll(/(?:\r\n?|\n|\u2028|\u2029)+/gu, " ")
    .replaceAll(/[!-/:-@[-`{-~]/gu, "\\$&");

const frontMatter = (value: unknown): string =>
  `---\n${JSON.stringify(value, undefined, 2)}\n---\n`;

// Markdown whose structured data a reader takes from its front matter, never
// from the prose after it. JSON is YAML, so the value is written as JSON.
export const withFrontMatter = (value: unknown, prose: string): string =>
  prose === "" ? frontMatter(value) : `${frontMatter(value)}\n${prose}`;

export const markdownLink = (label: string, url: string): string =>
  `[${escapeInline(label)}](${url.replaceAll("(", "%28").replaceAll(")", "%29")})`;

function linkTo(value: JsonValue, { base }: Rendering): string | undefined {
  const reference = resourceRefSchema.safeParse(value);
  if (!reference.success) return undefined;
  const url = referenceUrl(base, reference.data);
  return url === undefined ?
      escapeInline(reference.data.id)
    : markdownLink(reference.data.id, url);
}

// The record a schema shows a value as, or the reference it stands for.
function shapeOf(
  schema: BeadSchema,
  value: JsonValue,
  rendering: Rendering,
): BeadSchema {
  switch (schema.kind) {
    case "link":
      return schema.compact ?
          { kind: "ref" }
        : rendering.relationships(schema.relationship);
    case "d-u": {
      const kind = memberOf(value, "kind");
      const payload = schema.arms.find(({ tag }) => tag === kind)?.payload;
      const properties =
        payload?.kind === "record" ? payload.properties : undefined;
      return {
        kind: "record",
        properties: [
          { name: "kind", type: { kind: "any" }, required: true },
          ...(properties ?? []),
        ],
        open: properties === undefined,
      };
    }
    case "union": {
      const [only, other] = schema.options.filter((option) =>
        couldHold(option, value),
      );
      return only === undefined || other !== undefined ?
          ANY
        : shapeOf(only, value, rendering);
    }
    case "any":
    case "literal":
    case "scalar":
    case "json-type":
    case "record":
    case "ref":
    case "array":
    case "set":
    case "sequence":
    case "stream":
      return schema;
    default:
      return assertNever(schema);
  }
}

function couldHold(schema: BeadSchema, value: JsonValue): boolean {
  switch (schema.kind) {
    case "record":
      return (
        isJsonObject(value) &&
        schema.properties.every(
          ({ name, required }) => !required || Object.hasOwn(value, name),
        )
      );
    case "d-u":
      return schema.arms.some(({ tag }) => tag === memberOf(value, "kind"));
    case "ref":
    case "link":
      return isJsonObject(value) && typeof value["id"] === "string";
    case "array":
    case "set":
    case "sequence":
    case "stream":
      return isJsonArray(value);
    case "literal":
      return schema.value === value;
    case "scalar":
      return value !== null && typeof value !== "object";
    case "any":
    case "json-type":
    case "union":
      return true;
    default:
      return assertNever(schema);
  }
}

const recordFor = (
  schema: BeadSchema,
  value: JsonValue,
  rendering: Rendering,
): RecordSchema => {
  const shape = shapeOf(schema, value, rendering);
  return shape.kind === "record" ?
      shape
    : { kind: "record", properties: [], open: true };
};

// Every present property: the declared ones in order, then the open ones.
function presentFields(
  record: RecordSchema,
  value: Metadata,
): ReadonlyMap<string, Field> {
  const declared = record.properties.flatMap(({ name, type }) => {
    const member = memberOf(value, name);
    return member === undefined ? [] : [{ name, value: member, schema: type }];
  });
  const names = new Set(record.properties.map(({ name }) => name));
  const open = Object.entries(value)
    .filter(([name]) => !names.has(name))
    .toSorted(([left], [right]) => compareCodePoints(left, right))
    .map(([name, member]) => ({ name, value: member, schema: ANY }));
  return new Map(
    [...declared, ...open].map((field) => [field.name, field] as const),
  );
}

const pick = (
  fields: ReadonlyMap<string, Field>,
  names: ReadonlyArray<string>,
): ReadonlyArray<Field> =>
  names.flatMap((name) => {
    const field = fields.get(name);
    return field === undefined ? [] : [field];
  });

// The title first, then the selected fields, never the body.
function documentFields(
  record: RecordSchema,
  value: Metadata,
): ReadonlyArray<Field> {
  const { title, body, show } = record;
  const fields = presentFields(record, value);
  const names = [
    ...(title === undefined ? [] : [title]),
    ...(show ?? fields.keys()),
  ].filter((name) => name !== body);
  return pick(fields, [...new Set(names)]);
}

function listFields(
  record: RecordSchema,
  value: Metadata,
): ReadonlyArray<Field> {
  const { title, body, list } = record;
  const fields = presentFields(record, value);
  return pick(
    fields,
    list ??
      (title === undefined ?
        [...fields.keys()].filter((name) => name !== body)
      : [title]),
  );
}

// The name front matter gives to the pointer locating an extracted body.
export const BODY_PROPERTY = "bdp.body-property";

const pointerTo = (path: ReadonlyArray<string>): string =>
  path
    .map((name) => `/${name.replaceAll("~", "~0").replaceAll("/", "~1")}`)
    .join("");

// One HTTP Markdown document: the whole selected value as front matter, then
// either a record's one visible string body, verbatim, or a summary that
// carries no data the front matter lacks. A resource keeps its envelope, so
// its body sits under `body`. Undefined when the value already uses the
// pointer's name, since a reader would take that member for the pointer.
export function renderDocument(
  input: Readonly<{
    schema: BeadSchema;
    value: JsonValue;
    envelope?: Metadata;
  }> &
    Rendering,
): string | undefined {
  const { schema, value, envelope } = input;
  const whole = envelope ?? value;
  if (isJsonObject(whole) && Object.hasOwn(whole, BODY_PROPERTY))
    return undefined;
  if (isJsonArray(value)) {
    const shape = shapeOf(schema, value, input);
    const element = "element" in shape ? shape.element : ANY;
    return withFrontMatter(
      whole,
      value
        .map(
          (item) =>
            `- ${renderRow({ ...input, schema: element, value: item })}\n`,
        )
        .join(""),
    );
  }
  if (!isJsonObject(value) || shapeOf(schema, value, input).kind === "ref")
    return withFrontMatter(whole, `${renderRow(input)}\n`);
  const record = recordFor(schema, value, input);
  const body = textAt(record.body, value);
  if (record.body === undefined || body === undefined)
    return withFrontMatter(whole, summaryOf(record, value, input));
  const { [record.body]: _extracted, ...rest } = value;
  const path = [...(envelope === undefined ? [] : ["body"]), record.body];
  const structured =
    envelope === undefined ? rest : { ...envelope, body: rest };
  return `${frontMatter({ [BODY_PROPERTY]: pointerTo(path), ...structured })}${body}`;
}

// The title as a heading, then each other selected field on its own line.
function summaryOf(
  record: RecordSchema,
  value: Metadata,
  rendering: Rendering,
): string {
  const title = textAt(record.title, value);
  const fields = documentFields(record, value).filter(
    ({ name }) => name !== record.title,
  );
  return [
    ...(title === undefined || title === "" ?
      []
    : [`# ${escapeInline(title).trim()}\n`]),
    ...(fields.length === 0 ?
      []
    : [
        fields
          .map(
            (field) =>
              `- ${escapeInline(field.name)}: ${renderRow({ ...rendering, ...field })}\n`,
          )
          .join(""),
      ]),
  ].join("\n");
}

const textAt = (
  name: string | undefined,
  value: Metadata,
): string | undefined => {
  const text = name === undefined ? undefined : memberOf(value, name);
  return typeof text === "string" ? text : undefined;
};

// One line of a list. A representation links its title to the resource.
export function renderRow(
  input: Readonly<{ schema: BeadSchema; value: JsonValue; href?: string }> &
    Rendering,
): string {
  const { schema, value, href } = input;
  const shape = shapeOf(schema, value, input);
  if (shape.kind === "ref") {
    const link = linkTo(value, input);
    if (link !== undefined) return link;
  }
  if (typeof value === "string") return escapeInline(value);
  if (isJsonArray(value)) {
    const element = "element" in shape ? shape.element : ANY;
    return value
      .map((item) => renderRow({ ...input, schema: element, value: item }))
      .join(", ");
  }
  if (!isJsonObject(value)) return JSON.stringify(value);
  const record = recordFor(shape, value, input);
  const cells = listFields(record, value).map((field) => {
    const { href: _own, ...rest } = input;
    const text = renderRow({ ...rest, ...field });
    if (field.name !== record.title)
      return `${escapeInline(field.name)}: ${text}`;
    return href === undefined || typeof field.value !== "string" ?
        text
      : markdownLink(field.value, href);
  });
  return cells.length === 0 ? "{}" : cells.join(" · ");
}

// One line of a list of resources, linked by its title or else by its ID.
export function renderResourceRow(
  input: Readonly<{
    schema: BeadSchema;
    id: string;
    body: JsonValue | undefined;
  }> &
    Rendering,
): string {
  const { schema, id, body, base } = input;
  const href = localUrl(base, id);
  const value = body ?? {};
  const record = recordFor(schema, value, input);
  const row = renderRow({ ...input, value, href });
  return isJsonObject(value) && textAt(record.title, value) !== undefined ?
      row
    : `${markdownLink(id, href)} · ${row}`;
}
