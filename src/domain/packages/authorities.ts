// The packages every versioned scope installs, under the authorities their
// pinned distributions name.
const SET1 =
  "urn:bdp:rc7:252b7e2251de2712cfe189cb801e6b092603dea1d71975ed746530e86be70aa9";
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
