import type { HostPackage } from "../../engine/implementation.ts";
import documents from "../documents.json" with { type: "json" };
import { issueComputed } from "./computed.ts";
import {
  addDependency,
  countDependencyEdges,
  getDependencyTree,
  listBlockingDependencies,
  listDependencies,
  listDependencyCycles,
  listRelatedIssues,
  removeDependency,
} from "./edges.ts";
import {
  countReadyWork,
  getContext,
  getStats,
  listBlockedIssues,
  listReadyWork,
} from "./reads.ts";
import {
  claimIssue,
  claimNextIssue,
  closeIssue,
  deferIssue,
  heartbeatIssue,
  reclaimIssues,
  releaseIssue,
  reopenIssue,
} from "./transitions.ts";
import { ISSUE_PACKAGE, issueTags } from "./types.ts";
import { issueRules, issueWrites } from "./writes.ts";

export const issuePackage: HostPackage = {
  ...issueRules,
  distribution: ISSUE_PACKAGE,
  document: documents.issue,
  operations: {
    listReadyWork,
    countReadyWork,
    listBlockedIssues,
    getContext,
    getStats,
    claimIssue,
    claimNextIssue,
    releaseIssue,
    heartbeatIssue,
    closeIssue,
    reopenIssue,
    deferIssue,
    reclaimIssues,
    addDependency,
    removeDependency,
    listDependencies,
    countDependencyEdges,
    listRelatedIssues,
    getDependencyTree,
    listDependencyCycles,
    listBlockingDependencies,
  },
  computed: issueComputed,
  relationshipTags: issueTags,
  writes: issueWrites,
};
