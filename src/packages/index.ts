import type { HostPackage } from "../engine/implementation.ts";
import { annotationPackage } from "./annotation/index.ts";
import { issuePackage } from "./issue/index.ts";
import { memoryPackage } from "./memory/index.ts";

// The packages every versioned scope installs after Set 1, each after the ones
// it imports.
export const BUILT_IN_PACKAGES: ReadonlyArray<HostPackage> = [
  annotationPackage,
  issuePackage,
  memoryPackage,
];
