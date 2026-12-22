import type { LiveResource } from "../../contracts.ts";
import { reached } from "../operation.ts";

// One shortest cycle for each group of issues that all reach one another. No
// write path stores one, so this is what a check of the graph itself reports.
export function schedulingCycles(
  issues: ReadonlyArray<LiveResource>,
  next: (issue: LiveResource) => ReadonlyArray<LiveResource>,
): ReadonlyArray<ReadonlyArray<LiveResource>> {
  const settled = new Set<string>();
  return issues.flatMap((start) => {
    if (settled.has(start.id.id)) return [];
    const cycle = shortestCycle(start, next);
    if (cycle === undefined) return [];
    settled.add(start.id.id);
    for (const other of reached(start, next))
      if (reached(other, next).some(({ id }) => id.id === start.id.id))
        settled.add(other.id.id);
    return [cycle];
  });
}

function shortestCycle(
  start: LiveResource,
  next: (issue: LiveResource) => ReadonlyArray<LiveResource>,
): ReadonlyArray<LiveResource> | undefined {
  const seen = new Set<string>();
  let paths: ReadonlyArray<ReadonlyArray<LiveResource>> = [[start]];
  while (paths.length > 0) {
    const longer: ReadonlyArray<LiveResource>[] = [];
    for (const path of paths)
      for (const issue of next(path.at(-1) ?? start)) {
        if (issue.id.id === start.id.id) return path;
        if (seen.has(issue.id.id)) continue;
        seen.add(issue.id.id);
        longer.push([...path, issue]);
      }
    paths = longer;
  }
  return undefined;
}
