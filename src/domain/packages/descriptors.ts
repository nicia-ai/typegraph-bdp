import {
  type JsonValue,
  type LiveResource,
  type Metadata,
  resourceSchema,
} from "../../contracts.ts";
import type {
  BeadTypeBody,
  PackageBody,
  RecordSchema,
  TypeRef,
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
import { typeKey } from "./relationships.ts";

// The descriptors that reflect installed packages, each at the address it was
// installed under.

export const WRITE_ACTIONS = ["create", "update", "delete"] as const;
export type WriteAction = (typeof WRITE_ACTIONS)[number];

export type InstalledType = Readonly<{
  type: TypeRef;
  id: string;
  abstract: boolean;
  // The declared ancestors, nearest first.
  supertypes: ReadonlyArray<TypeRef>;
  schema: RecordSchema;
  defaults: ReadonlyMap<string, JsonValue>;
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

export type Descriptor = LiveResource &
  Readonly<{
    id: Readonly<{ id: string; rev: string }>;
    storageClass: "intrinsic";
  }>;

export type Digest = (text: string) => string;

export const SYSTEM_PACKAGES = "sys/packages";

export const operationId = (name: string, member: string): string =>
  `${SYSTEM_PACKAGES}/${name}/${member}`;

export const hash = (digest: Digest, value: unknown): string =>
  digest(canonicalJson(toJson(value) ?? null));

export const registrationKey = (action: WriteAction): string => `bdp.${action}`;

// Every descriptor is a Model resource whose revision digests its content.
export function describe(
  input: Readonly<{
    distributions: ReadonlyArray<BoundDistribution>;
    members: ReadonlyArray<Member>;
    types: ReadonlyMap<string, InstalledType>;
    operations: ReadonlyMap<string, InstalledOperation>;
    digest: Digest;
  }>,
): Readonly<{
  descriptors: ReadonlyArray<Descriptor>;
  prefixes: ReadonlyMap<string, PackageBody>;
}> {
  const { distributions, members, types, operations, digest } = input;
  const seal = (
    content: Readonly<{
      id: string;
      type: string;
      body: PackageBody | BeadTypeBody | InstalledOperation["body"];
      metadata?: Metadata | undefined;
    }>,
  ): Descriptor => sealDescriptor({ ...content, authority: MODEL, digest });
  const prefixes = new Map<string, PackageBody>();
  const packages = new Map<string, Descriptor>();
  for (const distribution of distributions) {
    const { authority, package: name, version, imports = {} } = distribution;
    const body: PackageBody = {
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
              member.space.authority === authority && member.kind !== "schema",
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
      ...packages.values(),
      ...members.flatMap((member): ReadonlyArray<Descriptor> => {
        const id = operationId(member.space.name, member.path);
        const { metadata } = describedBy(member.declaration);
        if (member.kind === "schema") return [];
        if (member.kind === "operation")
          return [
            seal({
              id,
              type: modelMember.operation,
              body: requireDefined(operations.get(id), id).body,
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
            body: typeBody(type, member.declaration),
            metadata: registeredMetadata(metadata, type),
          }),
        ];
      }),
    ],
  };
}

function typeBody(type: InstalledType, declaration: Declaration): BeadTypeBody {
  const [refines] = type.supertypes;
  const { about } = describedBy(declaration);
  return {
    packageAuthority: requireDefined(type.type.authority, "A type's authority"),
    memberName: type.type.type,
    ...(about === undefined ? {} : { about }),
    ...(refines === undefined ? {} : { refines }),
    ...(declaration.abstract === undefined ?
      {}
    : { abstract: declaration.abstract }),
    bodySchema: type.schema,
    supertypes: type.supertypes,
  };
}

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
