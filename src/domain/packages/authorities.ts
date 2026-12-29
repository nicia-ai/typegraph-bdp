import type { TypeRef } from "../../contracts/model.ts";

// The packages every versioned scope installs, under the authorities their
// pinned distributions name.
const SET1 =
  "urn:bdp:rc7:5999b9c0cebb08d29e7e9b880f86b759bc4b0afd0c618e287f5fbe02abd33c39";
export const MODEL = `${SET1}:model`;
export const CORE = `${SET1}:core`;
export const STDLIB = `${SET1}:stdlib`;

// The Model members this provider gives meaning to beyond their schema.
export const modelMember = {
  bead: "Bead",
  beadType: "BeadType",
  operation: "Operation",
  package: "Package",
  packageDefinition: "PackageDefinition",
  packageMember: "PackageMember",
  relationship: "Relationship",
  relationshipType: "RelationshipType",
  resourceId: "ResourceId",
  resourceRef: "ResourceRef",
} as const;
export const coreMember = {
  alias: "Alias",
  ref: "ref",
  rep: "rep",
  capabilities: "Capabilities",
  show: "show",
  list: "list",
  types: "types",
  operations: "operations",
  revisions: "revisions",
  changes: "changes",
  invoke: "invoke",
  export: "export",
  import: "import",
  create: "create",
  update: "update",
  delete: "delete",
  unpinned: "unpinned",
} as const;

export const isAlias = ({ type, authority }: TypeRef): boolean =>
  authority === CORE && type === coreMember.alias;

// Whether a declared record is a reference spelled out member by member.
export const isReferenceRecord = ({ type, authority }: TypeRef): boolean =>
  (authority === CORE && type === coreMember.unpinned) ||
  (authority === MODEL && type === modelMember.resourceId);
