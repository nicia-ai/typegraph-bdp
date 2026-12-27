import {
  type LiveResource,
  type Metadata,
  resourceSchema,
} from "../../contracts.ts";
import {
  type DeclaredType,
  type GraphTypeBody,
  memberIdOf,
  type PackageBody,
  type PackageDefinitionBody,
  type RecordSchema,
  type TypeRef,
} from "../../contracts/model.ts";
import { AppError } from "../../errors.ts";
import { requireDefined } from "../../result.ts";
import { canonicalJson, toJson } from "../json.ts";
import { describedBy } from "./annotations.ts";
import { MODEL, modelMember } from "./authorities.ts";
import type { BoundDistribution, Declaration } from "./distribution.ts";
import type {
  ComputeProperty,
  Invariant,
  Restore,
  RetiresWith,
} from "./extension.ts";
import type { Member } from "./namespace.ts";
import type { InstalledOperation } from "./operations.ts";
import { type Relationship } from "./relationships.ts";
import { typeKey } from "./schemas.ts";

// The descriptors that reflect installed packages, each at the address it was
// installed under.

export const WRITE_ACTIONS = ["create", "update", "delete"] as const;
export type WriteAction = (typeof WRITE_ACTIONS)[number];

export type InstalledType = Readonly<{
  type: DeclaredType;
  id: string;
  abstract: boolean;
  // The declared ancestors, nearest first.
  supertypes: ReadonlyArray<DeclaredType>;
  schema: RecordSchema;
  // The operation that carries out each write of this type, where one is
  // registered on it or on its nearest ancestor that registers one.
  writes: Readonly<Partial<Record<WriteAction, string>>>;
  // What derives each computed property, inherited ones included.
  computed: ReadonlyMap<string, ComputeProperty>;
  // What every stored resource of this type keeps true, ancestors' included.
  invariants: ReadonlyArray<Invariant>;
  // Which links retire a resource of this type with their target.
  retiresWith: ReadonlyArray<RetiresWith>;
  // What a current-state import changes in a resource of this type.
  restores: ReadonlyArray<Restore>;
  // Whether only the service makes resources of this type.
  serviceOwned: boolean;
}>;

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

export type Descriptor = LiveResource &
  Readonly<{
    id: Readonly<{ id: string; rev: string }>;
    storageClass: "intrinsic";
  }>;

export type Digest = (text: string) => string;

export const SYSTEM_PACKAGES = "sys/packages";
const DEFINITIONS = "sys/definitions";

export const operationId = (name: string, member: string): string =>
  `${SYSTEM_PACKAGES}/${name}/${member}`;

export const hash = (digest: Digest, value: unknown): string =>
  digest(canonicalJson(toJson(value) ?? null));

export const registrationKey = (action: WriteAction): string => `bdp.${action}`;

// Every descriptor is a Model resource whose revision digests its content.
export function describe(
  input: Readonly<{
    distributions: ReadonlyArray<BoundDistribution>;
    documents: ReadonlyMap<string, string>;
    members: ReadonlyArray<Member>;
    types: ReadonlyMap<string, InstalledType>;
    relationships: ReadonlyMap<string, Relationship>;
    operations: ReadonlyMap<string, InstalledOperation>;
    digest: Digest;
  }>,
): Readonly<{
  descriptors: ReadonlyArray<Descriptor>;
  prefixes: ReadonlyMap<string, PackageBody>;
}> {
  const { distributions, documents, members, types, operations, digest } =
    input;
  const relationshipOf = ({ space, path }: Member): Relationship | undefined =>
    input.relationships.get(
      typeKey({ authority: space.authority, type: path }),
    );
  const seal = (
    content: Readonly<{
      id: string;
      type: string;
      body:
        | PackageBody
        | PackageDefinitionBody
        | GraphTypeBody
        | InstalledOperation["body"];
      metadata?: Metadata | undefined;
    }>,
  ): Descriptor => sealDescriptor({ ...content, authority: MODEL, digest });
  const prefixes = new Map<string, PackageBody>();
  const packages = new Map<string, Descriptor>();
  const definitions = new Map<string, Descriptor>();
  for (const distribution of distributions) {
    const { authority, package: name, version, imports = {} } = distribution;
    const document = requireDefined(
      documents.get(authority),
      `The document of ${name}`,
    );
    const definition = seal({
      // One ID keeps one document, even where no revision can be pinned.
      id: `${DEFINITIONS}/${name}/${hash(digest, [authority, document])}`,
      type: modelMember.packageDefinition,
      body: { packageAuthority: authority, document },
    });
    definitions.set(authority, definition);
    const body: PackageBody = {
      definition: definition.id,
      name,
      version,
      packageAuthority: authority,
      imports: Object.fromEntries(
        Object.entries(imports).map(([alias, wanted]) => [
          alias,
          requireDefined(packages.get(wanted.authority), "An open import").id,
        ]),
      ),
      members: Object.fromEntries(
        members
          .filter(
            (member) =>
              member.space.authority === authority &&
              (member.kind !== "schema" ||
                relationshipOf(member) !== undefined),
          )
          .map(({ path }) => [path, { id: operationId(name, path) }]),
      ),
    };
    prefixes.set(name, body);
    packages.set(
      authority,
      seal({
        id: `${SYSTEM_PACKAGES}/${name}`,
        type: modelMember.package,
        body,
        metadata: distribution.$metadata,
      }),
    );
  }
  return {
    prefixes,
    descriptors: [
      ...definitions.values(),
      ...packages.values(),
      ...members.flatMap((member): ReadonlyArray<Descriptor> => {
        const id = operationId(member.space.name, member.path);
        const { metadata } = describedBy(member.declaration);
        const { id: definition } = requireDefined(
          definitions.get(member.space.authority),
          "A package's definition",
        );
        if (member.kind === "schema") {
          const relationship = relationshipOf(member);
          return relationship === undefined ?
              []
            : [
                seal({
                  id,
                  type: modelMember.relationshipType,
                  body: {
                    definition,
                    ...relationshipBody(relationship, member.declaration),
                  },
                  metadata,
                }),
              ];
        }
        if (member.kind === "operation")
          return [
            seal({
              id,
              type: modelMember.operation,
              body: {
                definition,
                ...requireDefined(operations.get(id), id).body,
              },
              metadata,
            }),
          ];
        const type = requireDefined(
          types.get(
            typeKey({ authority: member.space.authority, type: member.path }),
          ),
          id,
        );
        return [
          seal({
            id,
            type: modelMember.beadType,
            body: { definition, ...typeBody(type, member.declaration) },
            metadata: registeredMetadata(metadata, type),
          }),
        ];
      }),
    ],
  };
}

const graphType = (
  input: Readonly<{
    type: DeclaredType;
    supertypes: ReadonlyArray<DeclaredType>;
    schema: RecordSchema;
    declaration: Declaration;
  }>,
): GraphTypeBody => {
  const { type, supertypes, schema, declaration } = input;
  const [parent] = supertypes;
  const { about } = describedBy(declaration);
  return {
    packageAuthority: type.authority,
    memberName: type.type,
    ...(about === undefined ? {} : { about }),
    ...(parent === undefined ?
      {}
    : { refines: { kind: "type-ref", id: memberIdOf(parent) } }),
    ...(declaration.abstract === undefined ?
      {}
    : { abstract: declaration.abstract }),
    bodySchema: schema,
    supertypes: supertypes.map(memberIdOf),
  };
};

const typeBody = (
  { type, supertypes, schema }: InstalledType,
  declaration: Declaration,
): GraphTypeBody => graphType({ type, supertypes, schema, declaration });

const relationshipBody = (
  { type, families, schema }: Relationship,
  declaration: Declaration,
): GraphTypeBody =>
  graphType({
    type,
    schema,
    declaration,
    supertypes: [
      ...families.slice(1),
      { authority: MODEL, type: modelMember.relationship },
    ],
  });

function registeredMetadata(
  declared: Metadata | undefined,
  type: InstalledType,
): Metadata | undefined {
  const writes = WRITE_ACTIONS.flatMap((action) => {
    const id = type.writes[action];
    return id === undefined ? [] : [[registrationKey(action), { id }] as const];
  });
  return declared === undefined && writes.length === 0 ?
      undefined
    : { ...declared, ...Object.fromEntries(writes) };
}

function sealDescriptor(
  input: Readonly<{
    id: string;
    type: string;
    authority: string;
    body: object;
    metadata?: Metadata | undefined;
    digest: Digest;
  }>,
): Descriptor {
  const { id, type, authority, body, metadata, digest } = input;
  const content = {
    type,
    authority,
    body,
    ...(metadata === undefined ? {} : { metadata }),
    storageClass: "intrinsic",
  };
  const resource = resourceSchema.parse(
    toJson({ id: { id, rev: hash(digest, { id, ...content }) }, ...content }),
  );
  if (!isDescriptor(resource))
    throw new AppError("internal", `Invalid descriptor ${id}`);
  return resource;
}

const isDescriptor = (
  resource: Readonly<{ id: object; storageClass?: unknown; retired?: unknown }>,
): resource is Descriptor =>
  resource.storageClass === "intrinsic" &&
  resource.retired !== true &&
  "rev" in resource.id &&
  typeof resource.id.rev === "string";
