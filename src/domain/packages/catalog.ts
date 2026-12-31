import {
  type BeadSchema,
  type DeclaredType,
  type PackageBody,
  type RecordSchema,
  typeOfMember,
  type TypeRef,
} from "../../contracts/model.ts";
import type { DataRequirement } from "../../contracts/transfer.ts";
import { requireDefined } from "../../result.ts";
import { CORE, coreMember, MODEL, modelMember } from "./authorities.ts";
import { checkRelationship, checkType, defaultProblem } from "./checks.ts";
import {
  describe,
  type Descriptor,
  type Digest,
  hash,
  type InstalledType,
  isSubtype,
  operationId,
} from "./descriptors.ts";
import type { BoundDistribution, Declaration } from "./distribution.ts";
import type { ComputeProperty, PackageExtension } from "./extension.ts";
import {
  effectiveRecord,
  instantiate,
  parentOf,
  type Scoped,
} from "./instances.ts";
import { lower, recordSchema, typeRefOf } from "./lowering.ts";
import {
  invalidPackage,
  type Member,
  type Namespace,
  openNamespace,
} from "./namespace.ts";
import {
  type InstalledOperation,
  installOperation,
  type OperationBinding,
} from "./operations.ts";
import { registerWrites } from "./registrations.ts";
import {
  installRelationship,
  type Relationship,
  resolveTags,
  valueSchemaOf,
} from "./relationships.ts";
import { checkAnnotations, checkPackageAnnotations } from "./reserved.ts";
import { schemaKey, type Schemas, typeKey } from "./schemas.ts";

// The installed packages of one scope: what every type name means, which
// operation each address calls, and the descriptors that reflect both.

export type Catalog = Readonly<{
  // The URL the scope is served at, once known, which a reference may spell out.
  home?: string | undefined;
  types: ReadonlyMap<string, InstalledType>;
  typesById: ReadonlyMap<string, InstalledType>;
  operations: ReadonlyMap<string, InstalledOperation>;
  relationships: ReadonlyMap<string, Relationship>;
  // What the declared names inside every installed schema stand for.
  schemas: Schemas;
  // Each installed package's members by its root prefix.
  prefixes: ReadonlyMap<string, PackageBody>;
  descriptors: ReadonlyArray<Descriptor>;
  // What each authority defines, so a scope can refuse a second definition.
  definitions: ReadonlyMap<string, string>;
  digest: string;
  // What a file of data says of each installed package, by its authority.
  installations: ReadonlyMap<string, DataRequirement>;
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
    // The complete document of each distribution, by its authority.
    documents: ReadonlyMap<string, string>;
    bindingOf: BindingOf;
    // What the host supplies beside each distribution, by its authority.
    extensions?: ReadonlyMap<string, PackageExtension>;
    // Whether a Call can carry an idempotency key.
    idempotency: boolean;
    digest: Digest;
  }>,
): Catalog {
  const { distributions, documents, bindingOf, idempotency, digest } = input;
  const { extensions = new Map() } = input;
  const spaces = new Map<string, Namespace>();
  const names = new Set<string>();
  const named = new Map<string, BeadSchema>();
  for (const distribution of distributions) {
    const { authority, package: name } = distribution;
    if (spaces.has(authority))
      throw invalidPackage(name, `${authority} is already installed`);
    if (names.has(name))
      throw invalidPackage(name, "its root prefix is already bound");
    names.add(name);
    spaces.set(
      authority,
      openNamespace(distribution, { installed: spaces, schemas: named }),
    );
  }
  const members = [...spaces.values()].flatMap((space) => [
    ...space.members.values(),
  ]);
  for (const { package: name, $metadata } of distributions)
    checkPackageAnnotations(name, $metadata);
  for (const member of members) checkAnnotations(member);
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
  const schemas = schemasOf({ named, types, relationships });
  const relationshipOf = (type: DeclaredType): Relationship => {
    const relationship = relationships.get(typeKey(type));
    if (relationship === undefined)
      throw invalidPackage(type.type, "a link names no installed relationship");
    return relationship;
  };
  for (const type of types.values())
    checkType({ type, types, schemas, relationshipOf });
  for (const relationship of relationships.values())
    checkRelationship(schemas, relationship);
  for (const member of members) checkNamed(schemas, member);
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
        schemas,
      });
      return [[id, operation] as const];
    }),
  );
  const registered = registerWrites({ schemas, members, types, operations });
  const definitions = new Map(
    distributions.map((distribution) => [
      distribution.authority,
      hash(digest, distribution),
    ]),
  );
  const { descriptors, prefixes } = describe({
    distributions,
    documents,
    members,
    types: registered,
    relationships,
    operations,
    digest,
  });
  return {
    types: registered,
    typesById: new Map([...registered.values()].map((type) => [type.id, type])),
    operations,
    relationships,
    schemas,
    prefixes,
    descriptors,
    definitions,
    installations: new Map(
      distributions.map(
        ({ authority, package: name, version, imports = {} }) => [
          authority,
          {
            authority,
            definitionAuthority: authority,
            version,
            documentSha256: digest(
              requireDefined(
                documents.get(authority),
                `The document of ${name}`,
              ),
            ),
            imports: Object.fromEntries(
              Object.entries(imports).map(([alias, wanted]) => [
                alias,
                wanted.authority,
              ]),
            ),
          },
        ],
      ),
    ),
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

// A value schema nothing here uses is still one another package can import.
function checkNamed(schemas: Schemas, member: Member): void {
  if (
    member.kind !== "schema" ||
    member.declaration.typeParameters !== undefined
  )
    return;
  const problem = defaultProblem(schemas, lower(instantiate(member).scoped));
  if (problem !== undefined)
    throw invalidPackage(member.space.name, `${member.path}: ${problem}`);
}

const ANY_RECORD: RecordSchema = {
  kind: "record",
  properties: [],
  additionalProperties: { kind: "any" },
};
const NOTHING: RecordSchema = { kind: "record", properties: [] };

function schemasOf(
  input: Readonly<{
    named: ReadonlyMap<string, BeadSchema>;
    types: ReadonlyMap<string, InstalledType>;
    relationships: ReadonlyMap<string, Relationship>;
  }>,
): Schemas {
  const { named, types, relationships } = input;
  return {
    named: (reference) =>
      requireDefined(
        named.get(schemaKey(reference)),
        `The schema ${reference.id.memberName}`,
      ),
    link: (relationship) => {
      const found = relationships.get(typeKey(typeOfMember(relationship)));
      return found === undefined ? NOTHING : valueSchemaOf(found);
    },
    body: (type, ancestor) => {
      if (type.authority === undefined) return ANY_RECORD;
      return (
          ancestor === undefined ||
            isSubtype({ types, type, ancestor: typeOfMember(ancestor) })
        ) ?
          types.get(typeKey(type))?.schema
        : undefined;
    },
  };
}

// Resources only the service makes: installed members, packages and the
// capabilities document.
const SERVICE_OWNED: ReadonlySet<string> = new Set([
  typeKey({ authority: MODEL, type: modelMember.packageMember }),
  typeKey({ authority: MODEL, type: modelMember.package }),
  typeKey({ authority: MODEL, type: modelMember.packageDefinition }),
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
      const supertypes: DeclaredType[] = [];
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
      const schema = recordSchema(effectiveRecord(instance.scoped));
      return [
        [
          typeKey(type),
          {
            type,
            id: operationId(space.name, path),
            abstract: declaration.abstract === true,
            supertypes,
            schema,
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
