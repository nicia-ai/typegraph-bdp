import type { BeadSchema, RecordSchema } from "../../contracts/model.ts";
import { assertNever } from "../../result.ts";
import { sameJson } from "../json.ts";
import { resolved, sameSchema, type Schemas, schemasIn } from "./schemas.ts";

// Whether a stored union says which references a value holds. Two alternatives
// that admit one value must read the same references out of it.

export function unionProblem(
  schemas: Schemas,
  schema: BeadSchema,
): string | undefined {
  const ambiguous = schemasIn(schemas, schema).some(
    (item) =>
      item.kind === "union" &&
      item.options.some((left, index) =>
        item.options
          .slice(index + 1)
          .some((right) => disagrees(schemas, left, right)),
      ),
  );
  return ambiguous ?
      "a union has alternatives that admit one value and read different references from it"
    : undefined;
}

const holdsReference = (schemas: Schemas, schema: BeadSchema): boolean =>
  schemasIn(schemas, schema).some(
    ({ kind }) => kind === "ref" || kind === "link",
  );

const disagrees = (
  schemas: Schemas,
  left: BeadSchema,
  right: BeadSchema,
): boolean =>
  (holdsReference(schemas, left) || holdsReference(schemas, right)) &&
  !sameSchema(schemas, left, right) &&
  !isDisjoint(schemas, left, right);

const REFERENCE: RecordSchema = {
  kind: "record",
  properties: [
    { name: "scope", type: { kind: "any" }, required: false },
    { name: "id", type: { kind: "scalar", of: "string" }, required: true },
    { name: "rev", type: { kind: "scalar", of: "string" }, required: false },
  ],
};

type JsonKind = "null" | "boolean" | "number" | "string" | "array" | "object";

// What it takes to see the forms of a schema.
export type Shapes = Pick<Schemas, "named" | "link">;

// The forms one value of a schema can take, each a record where it is an
// object. An open one can take any, and one no value satisfies takes none.
type Form =
  | Readonly<{ kind: "open" }>
  | Readonly<{ kind: "plain"; json: JsonKind; schema: BeadSchema }>
  | Readonly<{ kind: "object"; record: RecordSchema }>;

function formsOf(schemas: Shapes, schema: BeadSchema): ReadonlyArray<Form> {
  const shape = resolved(schemas, schema);
  const plain = (json: JsonKind): ReadonlyArray<Form> => [
    { kind: "plain", json, schema: shape },
  ];
  switch (shape.kind) {
    case "never":
      return [];
    case "any":
    case "rep":
    case "sequence":
    case "stream":
      return [{ kind: "open" }];
    case "scalar":
      return plain(
        shape.of === "bool" ? "boolean"
        : shape.of === "number" || shape.of === "integer" ? "number"
        : "string",
      );
    case "literal": {
      const { value } = shape;
      if (value === null) return plain("null");
      if (typeof value === "boolean") return plain("boolean");
      if (typeof value === "number") return plain("number");
      return typeof value === "string" ? plain("string") : [{ kind: "open" }];
    }
    case "array":
    case "set":
    case "tuple":
      return plain("array");
    case "record":
      return [{ kind: "object", record: shape }];
    case "ref":
      return [{ kind: "object", record: REFERENCE }];
    case "link":
      return [
        {
          kind: "object",
          record: shape.compact ? REFERENCE : schemas.link(shape.relationship),
        },
      ];
    case "d-u":
      return shape.arms.map(({ tag, payload }) => {
        const record =
          payload === undefined ? undefined : resolved(schemas, payload);
        return {
          kind: "object",
          record: {
            ...(record?.kind === "record" ? record : {}),
            kind: "record",
            properties: [
              {
                name: "kind",
                required: true,
                type: { kind: "literal", value: tag },
              },
              ...(record?.kind === "record" ? record.properties : []),
            ],
          },
        };
      });
    case "union":
      return shape.options.flatMap((option) => formsOf(schemas, option));
    default:
      return assertNever(shape);
  }
}

// Whether no value satisfies both schemas, as far as their shapes show.
export const isDisjoint = (
  schemas: Shapes,
  left: BeadSchema,
  right: BeadSchema,
): boolean =>
  formsOf(schemas, left).every((one) =>
    formsOf(schemas, right).every((other) => areApart(schemas, one, other)),
  );

function areApart(schemas: Shapes, left: Form, right: Form): boolean {
  if (left.kind === "open" || right.kind === "open") return false;
  if (left.kind === "object" && right.kind === "object")
    return (
      separates(schemas, left.record, right.record) ||
      separates(schemas, right.record, left.record)
    );
  if (left.kind === "object" || right.kind === "object") return true;
  if (left.schema.kind === "tuple" && right.schema.kind === "tuple") {
    const { elements } = right.schema;
    return (
      left.schema.elements.length !== elements.length ||
      left.schema.elements.some((element, index) => {
        const other = elements[index];
        return other !== undefined && isDisjoint(schemas, element, other);
      })
    );
  }
  return (
    left.json !== right.json ||
    (left.schema.kind === "literal" &&
      right.schema.kind === "literal" &&
      !sameJson(left.schema.value, right.schema.value))
  );
}

// Whether a property one record requires keeps every value of it out of the
// other.
const separates = (
  schemas: Shapes,
  record: RecordSchema,
  other: RecordSchema,
): boolean =>
  record.properties.some(({ name, type, required, access }) => {
    if (!required || access === "computed") return false;
    const counterpart = other.properties.find((item) => item.name === name);
    if (counterpart !== undefined)
      return (
        counterpart.required && isDisjoint(schemas, type, counterpart.type)
      );
    const { additionalProperties: extra } = other;
    return extra === undefined || isDisjoint(schemas, type, extra);
  });
