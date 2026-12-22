import type {
  PackageBody,
  RecordSchema,
  TypeRef,
} from "../../contracts/model.ts";
import { CORE, coreMember, MODEL, modelMember } from "./authorities.ts";
import {
  describe,
  type Descriptor,
  type Digest,
  hash,
  type InstalledType,
  operationId,
  registrationKey,
  WRITE_ACTIONS,
  type WriteAction,
} from "./descriptors.ts";
import type { BoundDistribution, Declaration } from "./distribution.ts";
import type { ComputeProperty, PackageExtension } from "./extension.ts";
import { instantiate, parentOf, type Scoped } from "./instances.ts";
import { bodyRecord, defaultsOf, recordSchema, typeRefOf } from "./lowering.ts";
import {
  invalidPackage,
  type Member,
  type Namespace,
  openNamespace,
  resolveName,
  type ValueMember,
} from "./namespace.ts";
import {
  admitsSequence,
  type InstalledOperation,
  installOperation,
  matchesSignature,
  type OperationBinding,
} from "./operations.ts";
import { refinementProblem } from "./refinement.ts";
import {
  dropsPayload,
  installRelationship,
  linksIn,
  type Relationship,
  resolveTags,
  typeKey,
  valueSchemaOf,
} from "./relationships.ts";

// The installed packages of one scope: what every type name means, which
// operation each address calls, and the descriptors that reflect both.

export type Catalog = Readonly<{
  types: ReadonlyMap<string, InstalledType>;
  typesById: ReadonlyMap<string, InstalledType>;
  operations: ReadonlyMap<string, InstalledOperation>;
  relationships: ReadonlyMap<string, Relationship>;
  // Each installed package's members by its root prefix.
  prefixes: ReadonlyMap<string, PackageBody>;
  descriptors: ReadonlyArray<Descriptor>;
  // What each authority defines, so a scope can refuse a second definition.
  definitions: ReadonlyMap<string, string>;
  digest: string;
}>;

// Answers how an operation is carried out, or nothing if no code does.
export type BindingOf = (
  authority: string,
  member: string,
) => OperationBinding | undefined;

// Installs every distribution in order, each after the packages it imports, or
// throws and installs none.
export function installPackages(
  input: Readonly<{
    distributions: ReadonlyArray<BoundDistribution>;
    bindingOf: BindingOf;
    // What the host supplies beside each distribution, by its authority.
    extensions?: ReadonlyMap<string, PackageExtension>;
    // Whether a Call can carry an idempotency key.
    idempotency: boolean;
    digest: Digest;
  }>,
): Catalog {
  const { distributions, bindingOf, idempotency, digest } = input;
  const { extensions = new Map() } = input;
  const spaces = new Map<string, Namespace>();
  const names = new Set<string>();
  for (const distribution of distributions) {
    const { authority, package: name } = distribution;
    if (spaces.has(authority))
      throw invalidPackage(name, `${authority} is already installed`);
    if (names.has(name))
      throw invalidPackage(name, "its root prefix is already bound");
    names.add(name);
    spaces.set(authority, openNamespace(distribution, spaces));
  }
  const members = [...spaces.values()].flatMap((space) => [
    ...space.members.values(),
  ]);
  const types = installTypes(members, extensions);
  const declared = new Map(
    members.flatMap((member) => {
      const relationship =
        member.kind === "schema" ?
          installRelationship(member, (type, ancestor) =>
            isSubtype({ types, type, ancestor }),
          )
        : undefined;
      return relationship === undefined ?
          []
        : [[typeKey(relationship.type), relationship] as const];
    }),
  );
  const relationships = tagRelationships(declared, extensions);
  const relationshipOf = (type: TypeRef): Relationship => {
    const relationship = relationships.get(typeKey(type));
    if (relationship === undefined)
      throw invalidPackage(type.type, "a link names no installed relationship");
    return relationship;
  };
  for (const type of types.values()) checkType({ type, types, relationshipOf });
  const operations = new Map(
    members.flatMap((member) => {
      if (member.kind !== "operation") return [];
      const { space, path, module } = member;
      const binding = bindingOf(space.authority, path);
      if (binding === undefined)
        throw invalidPackage(space.name, `nothing implements ${path}`);
      const id = operationId(space.name, path);
      const operation = installOperation({
        member,
        id,
        binding,
        idempotency,
        scopeOf: (declaration: Declaration): Scoped => ({
          declaration,
          space,
          module,
          bindings: new Map(),
        }),
        relationships: (type) => valueSchemaOf(relationshipOf(type)),
      });
      return [[id, operation] as const];
    }),
  );
  const registered = registerWrites({ members, types, operations });
  const definitions = new Map(
    distributions.map((distribution) => [
      distribution.authority,
      hash(digest, distribution),
    ]),
  );
  const { descriptors, prefixes } = describe({
    distributions,
    members,
    types: registered,
    operations,
    digest,
  });
  return {
    types: registered,
    typesById: new Map([...registered.values()].map((type) => [type.id, type])),
    operations,
    relationships,
    prefixes,
    descriptors,
    definitions,
    digest: hash(
      digest,
      descriptors.map(({ id }) => [id.id, id.rev]),
    ),
  };
}

function tagRelationships(
  relationships: ReadonlyMap<string, Relationship>,
  extensions: ReadonlyMap<string, PackageExtension>,
): ReadonlyMap<string, Relationship> {
  const tagged = new Map(relationships);
  for (const [authority, { relationshipTags = {} }] of extensions)
    for (const [member, spellings] of Object.entries(relationshipTags)) {
      const key = typeKey({ authority, type: member });
      const family = relationships.get(key);
      if (family === undefined)
        throw invalidPackage(member, "is tagged but is no relationship");
      const tags = resolveTags({ family, spellings, relationships });
      tagged.set(key, { ...family, tags });
    }
  return tagged;
}

export function isSubtype(
  input: Readonly<{
    types: ReadonlyMap<string, InstalledType>;
    type: TypeRef;
    ancestor: TypeRef;
  }>,
): boolean {
  const { types, type, ancestor } = input;
  const wanted = typeKey(ancestor);
  return (
    typeKey(type) === wanted ||
    (types
      .get(typeKey(type))
      ?.supertypes.some((supertype) => typeKey(supertype) === wanted) ??
      false)
  );
}

// Resources only the service makes: installed members, packages and the
// capabilities document.
const SERVICE_OWNED: ReadonlySet<string> = new Set([
  typeKey({ authority: MODEL, type: modelMember.packageMember }),
  typeKey({ authority: MODEL, type: modelMember.package }),
  typeKey({ authority: CORE, type: coreMember.capabilities }),
]);

// Pairs each computed property with what derives it, the nearest type's first,
// and refuses code for a property that is not computed.
function computedOf(
  input: Readonly<{
    lineage: ReadonlyArray<TypeRef>;
    schema: RecordSchema;
    extensions: ReadonlyMap<string, PackageExtension>;
  }>,
): ReadonlyMap<string, ComputeProperty> {
  const { lineage, schema, extensions } = input;
  const supplied = new Map(
    lineage
      .toReversed()
      .flatMap(({ authority, type }) =>
        Object.entries(extensions.get(authority ?? "")?.computed?.[type] ?? {}),
      ),
  );
  const computed = new Set(
    schema.properties
      .filter(({ access }) => access === "computed")
      .map(({ name }) => name),
  );
  const stray = [...supplied.keys()].find((name) => !computed.has(name));
  if (stray !== undefined)
    throw invalidPackage(
      lineage[0]?.type ?? "",
      `${stray} is supplied as computed but not declared so`,
    );
  return supplied;
}

// What a type and its ancestors each declare in one part of their packages'
// extensions, the nearest type's first.
const declaredBy =
  (
    extensions: ReadonlyMap<string, PackageExtension>,
    lineage: ReadonlyArray<TypeRef>,
  ) =>
  <T>(
    part: (
      extension: PackageExtension,
    ) => Readonly<Record<string, T>> | undefined,
  ): ReadonlyArray<T> =>
    lineage.flatMap(({ authority, type }) => {
      const declared = part(extensions.get(authority ?? "") ?? {});
      const found =
        declared !== undefined && Object.hasOwn(declared, type) ?
          declared[type]
        : undefined;
      return found === undefined ? [] : [found];
    });

function installTypes(
  members: ReadonlyArray<Member>,
  extensions: ReadonlyMap<string, PackageExtension>,
): ReadonlyMap<string, InstalledType> {
  const installed = installMembers(members, extensions);
  for (const [authority, extension] of extensions) {
    const { computed, invariants, retiresWith, restores } = extension;
    const unknown = Object.keys({
      ...computed,
      ...invariants,
      ...retiresWith,
      ...restores,
    }).find((type) => !installed.has(typeKey({ authority, type })));
    if (unknown !== undefined)
      throw invalidPackage(unknown, "is extended but is no bead type");
  }
  return installed;
}

function installMembers(
  members: ReadonlyArray<Member>,
  extensions: ReadonlyMap<string, PackageExtension>,
): ReadonlyMap<string, InstalledType> {
  return new Map(
    members.flatMap((member) => {
      if (member.kind !== "type") return [];
      const instance = instantiate(member);
      const { space, path, declaration } = member;
      const supertypes: TypeRef[] = [];
      for (
        let parent = parentOf(instance.scoped);
        parent !== undefined;
        parent = parentOf(parent.scoped)
      ) {
        if (parent.member.kind !== "type")
          throw invalidPackage(
            space.name,
            `${path} refines ${parent.name}, which is not a bead type`,
          );
        supertypes.push(typeRefOf(parent));
        if (supertypes.length > members.length)
          throw invalidPackage(space.name, `${path} refines itself`);
      }
      const type = typeRefOf(instance);
      const record = bodyRecord(instance.scoped);
      const schema = recordSchema(record);
      return [
        [
          typeKey(type),
          {
            type,
            id: operationId(space.name, path),
            abstract: declaration.abstract === true,
            supertypes,
            schema,
            defaults: defaultsOf(record),
            writes: {},
            computed: computedOf({
              lineage: [type, ...supertypes],
              schema,
              extensions,
            }),
            invariants: declaredBy(extensions, [type, ...supertypes])(
              ({ invariants }) => invariants,
            ),
            retiresWith: declaredBy(extensions, [type, ...supertypes])(
              ({ retiresWith }) => retiresWith,
            ),
            restores: declaredBy(extensions, [type, ...supertypes])(
              ({ restores }) => restores,
            ),
            serviceOwned: [type, ...supertypes].some((item) =>
              SERVICE_OWNED.has(typeKey(item)),
            ),
          } satisfies InstalledType,
        ] as const,
      ];
    }),
  );
}

// Refuses a type whose refinement, presentation, links or computed properties
// this service cannot honor.
function checkType(
  input: Readonly<{
    type: InstalledType;
    types: ReadonlyMap<string, InstalledType>;
    relationshipOf: (type: TypeRef) => Relationship;
  }>,
): void {
  const { type, types, relationshipOf } = input;
  const name = type.type.type;
  const refuse = (detail: string): Error => invalidPackage(name, detail);
  const [nearest] = type.supertypes;
  const parent =
    nearest === undefined ? undefined : types.get(typeKey(nearest));
  if (parent !== undefined) {
    const problem = refinementProblem(type.schema, parent.schema);
    if (problem !== undefined) throw refuse(`refinement: ${problem}`);
  }
  if (admitsSequence(type.schema))
    throw refuse("a bead cannot hold a sequence");
  const computed = type.schema.properties.find(
    ({ name: property, access }) =>
      access === "computed" && !type.computed.has(property),
  );
  if (computed !== undefined && !type.serviceOwned)
    throw refuse(`nothing computes ${computed.name}`);
  for (const { compact, relationship } of linksIn(type.schema)) {
    const family = relationshipOf(relationship);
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
  checkPresentation(type.schema, refuse);
}

function checkPresentation(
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
      !isText(property.type)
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

function isText(schema: RecordSchema["properties"][number]["type"]): boolean {
  if (schema.kind === "scalar") return schema.of === "string";
  if (schema.kind === "literal")
    return schema.value === null || typeof schema.value === "string";
  return schema.kind === "union" && schema.options.every(isText);
}

// A registration names an operation of the defining package, or of one it
// imports, by its dotted name or by the package and the member's path.
function registeredOperation(
  member: ValueMember,
  name: string,
): Member | undefined {
  const { space, module } = member;
  const [first, ...rest] = name.split("/");
  return (
    resolveName({ space, module }, name) ??
    space.members.get(name) ??
    (first === space.name ?
      space
    : space.imports.get(first ?? "")
    )?.members.get(rest.join("/"))
  );
}

function registerWrites(
  input: Readonly<{
    members: ReadonlyArray<Member>;
    types: ReadonlyMap<string, InstalledType>;
    operations: ReadonlyMap<string, InstalledOperation>;
  }>,
): ReadonlyMap<string, InstalledType> {
  const { members, types, operations } = input;
  const own = new Map<string, InstalledType["writes"]>();
  for (const member of members) {
    if (member.kind !== "type") continue;
    const { space, path, declaration } = member;
    const writes: Partial<Record<WriteAction, string>> = {};
    for (const action of WRITE_ACTIONS) {
      const name = declaration.$metadata?.[registrationKey(action)];
      if (name === undefined) continue;
      const found =
        typeof name === "string" ?
          registeredOperation(member, name)
        : undefined;
      const operation =
        found === undefined ? undefined : (
          operations.get(operationId(found.space.name, found.path))
        );
      const core = [...operations.values()].find(
        (candidate) =>
          candidate.authority === CORE && candidate.member === action,
      );
      if (
        operation === undefined ||
        core === undefined ||
        !matchesSignature(operation, core)
      )
        throw invalidPackage(
          space.name,
          `${path} registers no operation with Core's ${action} signature`,
        );
      writes[action] = operation.id;
    }
    own.set(typeKey({ authority: space.authority, type: path }), writes);
  }
  return new Map(
    [...types].map(([key, type]) => [
      key,
      {
        ...type,
        // The nearest registration wins, so ancestors are spread first.
        writes: [type.type, ...type.supertypes]
          .toReversed()
          .reduce<InstalledType["writes"]>(
            (effective, item) => ({ ...effective, ...own.get(typeKey(item)) }),
            {},
          ),
      },
    ]),
  );
}
