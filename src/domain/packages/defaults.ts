import type { JsonValue } from "../../contracts.ts";
import type { BeadSchema, RecordSchema } from "../../contracts/model.ts";
import { assertNever, err, ok, type Result } from "../../result.ts";
import {
  canonicalJson,
  isJsonArray,
  isJsonObject,
  memberOf,
  withMember,
} from "../json.ts";
import { resolved, type Schemas } from "./schemas.ts";
import { valueProblem } from "./value.ts";

// Fills in what a new value leaves out, wherever its schema declares a default.
// What was supplied stays, null and empty values included. A value its schema
// refuses comes back unchanged, for the check that follows to report.
export function withDefaults(
  schemas: Schemas,
  schema: BeadSchema,
  value: JsonValue,
): Result<JsonValue, string> {
  const shape = resolved(schemas, schema);
  switch (shape.kind) {
    case "record":
      return fillRecord(schemas, shape, value);
    case "link":
      return shape.compact ?
          ok(value)
        : fillRecord(schemas, schemas.link(shape.relationship), value);
    case "d-u": {
      const payload = shape.arms.find(
        ({ tag }) => tag === memberOf(value, "kind"),
      )?.payload;
      return payload === undefined ?
          ok(value)
        : withDefaults(schemas, payload, value);
    }
    case "array":
    case "set": {
      if (!isJsonArray(value)) return ok(value);
      const filled: JsonValue[] = [];
      for (const item of value) {
        const element = withDefaults(schemas, shape.element, item);
        if (!element.ok) return element;
        filled.push(element.value);
      }
      return ok(filled);
    }
    case "tuple": {
      if (!isJsonArray(value)) return ok(value);
      const filled: JsonValue[] = [];
      for (const [index, item] of value.entries()) {
        const place = shape.elements[index];
        const element =
          place === undefined ? ok(item) : withDefaults(schemas, place, item);
        if (!element.ok) return element;
        filled.push(element.value);
      }
      return ok(filled);
    }
    case "union":
      return fillUnion(schemas, shape.options, value);
    case "any":
    case "never":
    case "literal":
    case "scalar":
    case "rep":
    case "ref":
    case "sequence":
    case "stream":
      return ok(value);
    default:
      return assertNever(shape);
  }
}

function fillRecord(
  schemas: Schemas,
  { properties, additionalProperties }: RecordSchema,
  value: JsonValue,
): Result<JsonValue, string> {
  if (!isJsonObject(value)) return ok(value);
  let filled = value;
  if (additionalProperties !== undefined) {
    const declared = new Set(properties.map(({ name }) => name));
    for (const [name, member] of Object.entries(value)) {
      if (declared.has(name)) continue;
      const extra = withDefaults(schemas, additionalProperties, member);
      if (!extra.ok) return extra;
      filled = withMember(filled, name, extra.value);
    }
  }
  for (const { name, type, default: fallback } of properties) {
    const supplied = memberOf(filled, name) ?? fallback;
    if (supplied === undefined) continue;
    const member = withDefaults(schemas, type, supplied);
    if (!member.ok) return member;
    filled = withMember(filled, name, member.value);
  }
  return ok(filled);
}

// Each alternative completes the value on its own. Two that disagree about the
// result leave no way to choose, since their order means nothing.
function fillUnion(
  schemas: Schemas,
  options: ReadonlyArray<BeadSchema>,
  value: JsonValue,
): Result<JsonValue, string> {
  const results = new Map<string, JsonValue>();
  for (const option of options) {
    const filled = withDefaults(schemas, option, value);
    if (
      filled.ok &&
      valueProblem({ schema: option, value: filled.value, schemas }) ===
        undefined
    )
      results.set(canonicalJson(filled.value), filled.value);
  }
  const [only, second] = [...results.values()];
  if (second !== undefined)
    return err("Alternatives of a union supply different defaults");
  return ok(only === undefined ? value : only);
}
