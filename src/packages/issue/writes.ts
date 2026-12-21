import type { TypeWrites } from "../../engine/implementation.ts";
import { createWith } from "../writes.ts";

// Only the dependency operations fill the set an issue starts with.
export const issueWrites: TypeWrites = {
  Issue: { create: createWith(() => ({ dependencies: [] })) },
};
