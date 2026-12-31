import {
  type BeadSchema,
  type DeclaredType,
  type RecordSchema,
  typeOfMember,
} from "../../contracts/model.ts";
import { type InstalledType, isSubtype } from "./descriptors.ts";
import { invalidPackage } from "./namespace.ts";
import { admitsSequence } from "./operations.ts";
import { refinementProblem } from "./refinement.ts";
import { dropsPayload, type Relationship } from "./relationships.ts";
import { resolved, type Schemas, schemasIn, typeKey } from "./schemas.ts";
import { unionProblem } from "./unions.ts";
import { valueProblem } from "./value.ts";

// What a declaration has to keep to for this service to honor it. Whatever does
// not is refused before anything is installed.

// Refuses a type whose refinement, presentation, links or computed properties
// this service cannot honor.
export function checkType(
  input: Readonly<{
    type: InstalledType;
    types: ReadonlyMap<string, InstalledType>;
    schemas: Schemas;
    relationshipOf: (type: DeclaredType) => Relationship;
  }>,
): void {
  const { type, types, schemas, relationshipOf } = input;
  const name = type.type.type;
  const refuse = (detail: string): Error => invalidPackage(name, detail);
  // A nearer parent may close what a farther one holds open to one type.
  for (const supertype of type.supertypes) {
    const parent = types.get(typeKey(supertype));
    if (parent === undefined) continue;
    const problem = refinementProblem(schemas, type.schema, parent.schema);
    if (problem !== undefined) throw refuse(`refinement: ${problem}`);
  }
  const computed = type.schema.properties.find(
    ({ name: property, access }) =>
      access === "computed" && !type.computed.has(property),
  );
  if (computed !== undefined && !type.serviceOwned)
    throw refuse(`nothing computes ${computed.name}`);
  const problem = storedProblem(schemas, type.schema);
  if (problem !== undefined) throw refuse(problem);
  for (const link of schemasIn(schemas, type.schema)) {
    if (link.kind !== "link") continue;
    const { compact } = link;
    const family = relationshipOf(typeOfMember(link.relationship));
    if (family.abstract && family.tags === undefined)
      throw refuse(
        `${family.type.type} is abstract, and nothing tags the concrete relationship a value belongs to`,
      );
    if (
      !type.abstract &&
      !isSubtype({ types, type: type.type, ancestor: family.source })
    )
      throw refuse(`${family.type.type} cannot have this type as its source`);
    if (compact && dropsPayload(family))
      throw refuse(`a compact ${family.type.type} would drop its payload`);
  }
  checkPresentation(schemas, type.schema, refuse);
}

// Why no resource can store what a schema describes.
function storedProblem(
  schemas: Schemas,
  schema: BeadSchema,
): string | undefined {
  if (admitsSequence(schemas, schema)) return "a bead cannot hold a sequence";
  return defaultProblem(schemas, schema) ?? unionProblem(schemas, schema);
}

// What a link stores is reached through its relationship, so no walk of the
// types that hold it comes to its payload.
export function checkRelationship(
  schemas: Schemas,
  relationship: Relationship,
): void {
  const { type, schema } = relationship;
  const problem = storedProblem(schemas, schema);
  if (problem !== undefined) throw invalidPackage(type.type, problem);
}

export function defaultProblem(
  schemas: Schemas,
  schema: BeadSchema,
): string | undefined {
  for (const record of schemasIn(schemas, schema)) {
    if (record.kind !== "record") continue;
    for (const { name, type, access, default: fallback } of record.properties) {
      if (fallback === undefined) continue;
      if (access === "computed") return `computed ${name} has a default`;
      const problem = valueProblem({ schema: type, value: fallback, schemas });
      if (problem !== undefined)
        return `the default of ${name} is invalid: ${problem}`;
    }
  }
  return undefined;
}

function checkPresentation(
  schemas: Schemas,
  schema: RecordSchema,
  refuse: (detail: string) => Error,
): void {
  const properties = new Map(
    schema.properties.map((item) => [item.name, item]),
  );
  const { title, body, show = [], list = [] } = schema;
  if (title !== undefined && title === body)
    throw refuse("its title and body are the same property");
  for (const role of [title, body]) {
    if (role === undefined) continue;
    const property = properties.get(role);
    if (
      property === undefined ||
      property.access === "computed" ||
      !isText(schemas, property.type)
    )
      throw refuse(`${role} is not a stored string property`);
  }
  for (const selector of [show, list]) {
    if (new Set(selector).size !== selector.length)
      throw refuse("a presentation list repeats a property");
    const unknown = selector.find((item) => !properties.has(item));
    if (unknown !== undefined) throw refuse(`${unknown} is not a property`);
  }
}

function isText(schemas: Schemas, declared: BeadSchema): boolean {
  const schema = resolved(schemas, declared);
  if (schema.kind === "scalar") return schema.of === "string";
  if (schema.kind === "literal")
    return schema.value === null || typeof schema.value === "string";
  return (
    schema.kind === "union" &&
    schema.options.every((option) => isText(schemas, option))
  );
}
