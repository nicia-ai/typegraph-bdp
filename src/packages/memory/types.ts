import { boundDistributionSchema } from "../../domain/packages/distribution.ts";
import type { OwnType } from "../operation.ts";
import distribution from "./distribution.json" with { type: "json" };

export const MEMORY_PACKAGE = boundDistributionSchema.parse(distribution);

const typeRef = (type: string): OwnType => ({
  authority: MEMORY_PACKAGE.authority,
  type,
});
export const MEMORY = typeRef("Memory");
export const CONSTRAINT = typeRef("Constraint");
