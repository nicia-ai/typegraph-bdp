// The packages every versioned scope installs, under the authorities their
// pinned distributions name.
const SET1 =
  "urn:bdp:rc7:707d5c5a98c64a42d2fb2d16c2e81813b89c0c8afc91e399f4ebed9afaaf11ab";
export const MODEL = `${SET1}:model`;
export const CORE = `${SET1}:core`;
export const STDLIB = `${SET1}:stdlib`;

// The Model members this provider gives meaning to beyond their schema.
export const modelMember = {
  bead: "Bead",
  beadType: "BeadType",
  operation: "Operation",
  package: "Package",
  packageMember: "PackageMember",
  relationship: "Relationship",
  resourceRef: "ResourceRef",
} as const;
export const coreMember = {
  alias: "Alias",
  capabilities: "Capabilities",
  show: "show",
  list: "list",
  export: "export",
  import: "import",
  create: "create",
  update: "update",
  delete: "delete",
} as const;
