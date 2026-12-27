import type { HostPackage } from "../../engine/implementation.ts";
import documents from "../documents.json" with { type: "json" };
import {
  createReference,
  createRequires,
  createSubjectTo,
  createSubrequirement,
  forget,
  remember,
  supersedeMemory,
} from "./changes.ts";
import { memoryComputed } from "./computed.ts";
import { MEMORY_PACKAGE } from "./types.ts";
import {
  getParent,
  getSubrequirements,
  getSuccessorChain,
  listConstraints,
  listReferencedBy,
  listReferences,
  listRequiredBy,
  listRequirements,
  listSubjects,
  listSupersedes,
  memories,
  recall,
} from "./views.ts";
import { memoryRules, memoryWrites } from "./writes.ts";

export const memoryPackage: HostPackage = {
  ...memoryRules,
  distribution: MEMORY_PACKAGE,
  document: documents.memory,
  operations: {
    createReference,
    supersedeMemory,
    createRequires,
    createSubrequirement,
    createSubjectTo,
    listReferences,
    listReferencedBy,
    getSuccessorChain,
    listSupersedes,
    listRequirements,
    listRequiredBy,
    getSubrequirements,
    getParent,
    listConstraints,
    listSubjects,
    remember,
    recall,
    forget,
    memories,
  },
  computed: memoryComputed,
  writes: memoryWrites,
};
