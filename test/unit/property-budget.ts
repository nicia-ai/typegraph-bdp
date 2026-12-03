// Centralized fast-check run-budget helper.
// Set `PROPERTY_RUNS_SCALE=10` in nightly/deep CI lanes to amplify coverage
// without modifying individual test files.

export type RunBudget = Readonly<{
  ci: number;
  local: number;
}>;

export function propertyRuns(budget: RunBudget): number {
  const isCi = process.env["CI"] === "true" || process.env["CI"] === "1";
  const base = isCi ? budget.ci : budget.local;
  const rawScale = process.env["PROPERTY_RUNS_SCALE"];
  if (rawScale === undefined || rawScale === "") return base;
  const scale = Number(rawScale);
  if (!Number.isFinite(scale) || scale <= 0) return base;
  return Math.max(1, Math.round(base * scale));
}

// A trace opens a store per run, so an engine that opens slowly runs a fraction of the budget.
export function scaledRuns(budget: RunBudget, scale: number): number {
  return Math.max(1, Math.round(propertyRuns(budget) * scale));
}
