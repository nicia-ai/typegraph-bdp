import type {
  BeadSchema,
  PropertySchema,
  RecordSchema,
  ScalarSchema,
} from "../../contracts/model.ts";
import { sameJson } from "../json.ts";
import { resolved, sameSchema, type Schemas } from "./schemas.ts";
import { valueProblem } from "./value.ts";

// Whether a refinement keeps its parent's promises: every inherited property
// stays, stays required, keeps its access, and admits no value the parent
// refuses. Narrowing that cannot be shown is refused.

export function refinementProblem(
  schemas: Schemas,
  child: RecordSchema,
  parent: RecordSchema,
): string | undefined {
  const own = new Map(child.properties.map((item) => [item.name, item]));
  for (const inherited of parent.properties) {
    const refined = own.get(inherited.name);
    if (refined === undefined) return `${inherited.name} is dropped`;
    const fault = propertyProblem(schemas, refined, inherited);
    if (fault !== undefined) return `${inherited.name} ${fault}`;
  }
  const { additionalProperties: extra } = parent;
  if (extra === undefined) return undefined;
  // What the parent asks of every other member binds the ones a child names.
  const known = new Set(parent.properties.map(({ name }) => name));
  const wider = child.properties.find(
    ({ name, type }) => !known.has(name) && !narrows(schemas, type, extra),
  );
  if (wider !== undefined)
    return `${wider.name} admits values its parent refuses`;
  return (
      child.additionalProperties === undefined ||
        narrows(schemas, child.additionalProperties, extra)
    ) ?
      undefined
    : "the additional members admit values its parent refuses";
}

function propertyProblem(
  schemas: Schemas,
  refined: PropertySchema,
  inherited: PropertySchema,
): string | undefined {
  if (inherited.required && !refined.required) return "is no longer required";
  if (refined.required && resolved(schemas, refined.type).kind === "never")
    return "is required, and no value satisfies it";
  if (inherited.access !== undefined && refined.access !== inherited.access)
    return `is no longer ${inherited.access}`;
  return narrows(schemas, refined.type, inherited.type) ? undefined : (
      "admits values its parent refuses"
    );
}

function narrows(
  schemas: Schemas,
  refined: BeadSchema,
  inherited: BeadSchema,
): boolean {
  const child = resolved(schemas, refined);
  const parent = resolved(schemas, inherited);
  if (
    child.kind === "never" ||
    parent.kind === "any" ||
    sameSchema(schemas, child, parent)
  )
    return true;
  if (child.kind === "union")
    return child.options.every((option) => narrows(schemas, option, parent));
  if (parent.kind === "union")
    return parent.options.some((option) => narrows(schemas, child, option));
  if (child.kind === "literal")
    return (
      parent.kind === "scalar" &&
      valueProblem({
        schema: parent,
        value: child.value,
        schemas,
      }) === undefined
    );
  if (child.kind === "scalar" && parent.kind === "scalar")
    return narrowsScalar(child, parent);
  if (child.kind === "record" && parent.kind === "record")
    return (
      refinementProblem(schemas, child, parent) === undefined &&
      (parent.additionalProperties !== undefined ||
        (child.additionalProperties === undefined &&
          child.properties.length === parent.properties.length))
    );
  if (child.kind === "d-u" && parent.kind === "d-u")
    return child.arms.every(({ tag, payload }) => {
      const arm = parent.arms.find((candidate) => candidate.tag === tag);
      if (payload === undefined || arm?.payload === undefined)
        return arm !== undefined && payload === arm.payload;
      return narrows(schemas, payload, arm.payload);
    });
  if (child.kind === "tuple" && parent.kind === "tuple")
    return (
      child.elements.length === parent.elements.length &&
      parent.elements.every((element, index) => {
        const own = child.elements[index];
        return own !== undefined && narrows(schemas, own, element);
      })
    );
  if (child.kind === "tuple" && parent.kind === "array") {
    const {
      minItems = 0,
      maxItems = Infinity,
      uniqueItems,
    } = parent.constraints ?? {};
    const { length } = child.elements;
    return (
      uniqueItems !== true &&
      minItems <= length &&
      length <= maxItems &&
      child.elements.every((item) => narrows(schemas, item, parent.element))
    );
  }
  if (
    (child.kind === "array" || child.kind === "set") &&
    parent.kind === "array" &&
    parent.constraints === undefined
  )
    return narrows(schemas, child.element, parent.element);
  if (child.kind === "set" && parent.kind === "set")
    return (
      sameJson(child.on ?? null, parent.on ?? null) &&
      narrows(schemas, child.element, parent.element)
    );
  return (
    parent.kind === "ref" &&
    parent.to === undefined &&
    (child.kind === "ref" || (child.kind === "link" && child.compact))
  );
}

function narrowsScalar(child: ScalarSchema, parent: ScalarSchema): boolean {
  if (
    child.of !== parent.of &&
    !(child.of === "integer" && parent.of === "number") &&
    !(child.of === "bytes" && parent.of === "string")
  )
    return false;
  const own = child.constraints ?? {};
  const bounds = parent.constraints ?? {};
  const atLeast = (
    mine: number | undefined,
    theirs: number | undefined,
  ): boolean => theirs === undefined || (mine !== undefined && mine >= theirs);
  const atMost = (
    mine: number | undefined,
    theirs: number | undefined,
  ): boolean => theirs === undefined || (mine !== undefined && mine <= theirs);
  return (
    atLeast(own.minimum, bounds.minimum) &&
    atLeast(own.exclusiveMinimum, bounds.exclusiveMinimum) &&
    atLeast(own.minLength, bounds.minLength) &&
    atMost(own.maximum, bounds.maximum) &&
    atMost(own.exclusiveMaximum, bounds.exclusiveMaximum) &&
    atMost(own.maxLength, bounds.maxLength) &&
    (bounds.pattern === undefined || own.pattern === bounds.pattern) &&
    (bounds.multipleOf === undefined ||
      own.multipleOf === bounds.multipleOf ||
      (bounds.multipleOf === 1 && child.of === "integer"))
  );
}
