import type { TypeRef } from "../../contracts/model.ts";
import { distributionSchema } from "../../domain/packages/distribution.ts";
import distribution from "./distribution.json" with { type: "json" };

export const ANNOTATION = distributionSchema.parse(distribution);

const typeRef = (type: string): TypeRef => ({
  authority: ANNOTATION.authority,
  type,
});
export const LABEL = typeRef("Label");
export const COMMENT = typeRef("Comment");
// The property holding the bead an annotation is attached to.
export const ANNOTATION_TARGET = "target";
