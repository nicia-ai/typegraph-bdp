import type { HostPackage } from "../../engine/implementation.ts";
import { operationsOf } from "../pending.ts";
import { issueComputed } from "./computed.ts";
import { ISSUE_PACKAGE, issueTags } from "./types.ts";
import { issueWrites } from "./writes.ts";

export const issuePackage: HostPackage = {
  distribution: ISSUE_PACKAGE,
  operations: operationsOf(ISSUE_PACKAGE, {}),
  computed: issueComputed,
  relationshipTags: issueTags,
  writes: issueWrites,
};
