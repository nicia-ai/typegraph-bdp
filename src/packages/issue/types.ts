import { z } from "zod";

import { boundDistributionSchema } from "../../domain/packages/distribution.ts";
import type { RelationshipTags } from "../../domain/packages/extension.ts";
import { requireDefined } from "../../result.ts";
import type { OwnType } from "../operation.ts";
import distribution from "./distribution.json" with { type: "json" };

export const ISSUE_PACKAGE = boundDistributionSchema.parse(distribution);

const typeRef = (type: string): OwnType => ({
  authority: ISSUE_PACKAGE.authority,
  type,
});
export const ISSUE = typeRef("Issue");
export const DEPENDENCY = typeRef("Dependency");

// The concrete relationship each external spelling selects: its words,
// capitalized and joined.
const relationshipNamed = (spelling: string): string =>
  spelling
    .split("-")
    .map((word) => `${word.charAt(0).toUpperCase()}${word.slice(1)}`)
    .join("");

const spellings = requireDefined(
  ISSUE_PACKAGE.beadSchemas?.["DependencyTypeName"]?.anyOf,
  "The Issue package names its dependency types",
).map((option) => z.string().parse(option.const));

export const dependencyTags: Readonly<Record<string, string>> =
  Object.fromEntries(
    spellings.map((spelling) => [spelling, relationshipNamed(spelling)]),
  );
export const issueTags: RelationshipTags = { Dependency: dependencyTags };
