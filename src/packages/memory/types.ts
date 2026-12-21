import type { TypeRef } from "../../contracts/model.ts";
import { distributionSchema } from "../../domain/packages/distribution.ts";
import distribution from "./distribution.json" with { type: "json" };

export const MEMORY_PACKAGE = distributionSchema.parse(distribution);

const typeRef = (type: string): TypeRef => ({
  authority: MEMORY_PACKAGE.authority,
  type,
});
export const MEMORY = typeRef("Memory");
export const CONSTRAINT = typeRef("Constraint");
