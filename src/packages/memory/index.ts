import type { HostPackage } from "../../engine/implementation.ts";
import { operationsOf } from "../pending.ts";
import { memoryComputed } from "./computed.ts";
import { MEMORY_PACKAGE } from "./types.ts";

export const memoryPackage: HostPackage = {
  distribution: MEMORY_PACKAGE,
  operations: operationsOf(MEMORY_PACKAGE, {}),
  computed: memoryComputed,
};
