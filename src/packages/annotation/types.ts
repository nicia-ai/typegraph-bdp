import { boundDistributionSchema } from "../../domain/packages/distribution.ts";
import type { OwnType } from "../operation.ts";
import distribution from "./distribution.json" with { type: "json" };

export const ANNOTATION = boundDistributionSchema.parse(distribution);

const typeRef = (type: string): OwnType => ({
  authority: ANNOTATION.authority,
  type,
});
export const LABEL = typeRef("Label");
export const COMMENT = typeRef("Comment");
// The property holding the bead an annotation is attached to.
export const ANNOTATION_TARGET = "target";
