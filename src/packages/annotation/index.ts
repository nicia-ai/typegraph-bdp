import type { HostPackage } from "../../engine/implementation.ts";
import { operationsOf } from "../pending.ts";
import { ANNOTATION } from "./types.ts";
import { annotationWrites } from "./writes.ts";

export const annotationPackage: HostPackage = {
  distribution: ANNOTATION,
  operations: operationsOf(ANNOTATION, {}),
  writes: annotationWrites,
};
