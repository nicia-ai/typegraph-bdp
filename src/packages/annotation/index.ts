import type { HostPackage } from "../../engine/implementation.ts";
import documents from "../documents.json" with { type: "json" };
import { addComment, listComments } from "./comments.ts";
import { annotationRules } from "./invariants.ts";
import {
  addLabels,
  propagateLabel,
  removeLabels,
  removeLabelsByPrefix,
  renameLabel,
} from "./labels.ts";
import { ANNOTATION } from "./types.ts";
import { annotationWrites } from "./writes.ts";

export const annotationPackage: HostPackage = {
  ...annotationRules,
  distribution: ANNOTATION,
  document: documents.annotation,
  operations: {
    addComment,
    listComments,
    addLabels,
    removeLabels,
    renameLabel,
    propagateLabel,
    removeLabelsByPrefix,
  },
  writes: annotationWrites,
};
