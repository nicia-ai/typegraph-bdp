import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import {
  check,
  conform,
  type ConformResult,
  type Observation,
} from "everystate";
import { expect } from "vitest";

export type Mutation = Readonly<{
  name: string;
  status: "invariant" | "action-property";
  before: string;
  after: string;
}>;

export function tlaModel(root: string): Readonly<{
  source: string;
  config: string;
  explore: () => ReturnType<typeof check>["result"];
  // `bound` adjusts the configuration's constants for this one check.
  checkMutant: (
    mutation: Mutation,
    bound?: (config: string) => string,
  ) => ReturnType<typeof check>["result"];
  match: (trace: Observation[], traceConfig?: string) => ConformResult;
}> {
  const specs = resolve(import.meta.dirname, "../../specs");
  const source = readFileSync(resolve(specs, `${root}.tla`), "utf8");
  const config = readFileSync(resolve(specs, `${root}.cfg`), "utf8");
  return {
    source,
    config,
    explore: () => check({ root, modules: { [root]: source }, config }).result,
    checkMutant({ name, before, after }, bound = (unbounded) => unbounded) {
      const buggy = source.replace(before, after);
      expect(buggy).not.toBe(source);
      const focusedConfig = config
        .split("\n")
        .filter(
          (line) =>
            !/^(?:INVARIANT|PROPERTY) /u.test(line) ||
            line.endsWith(` ${name}`),
        )
        .join("\n");
      const { result } = check({
        root,
        modules: { [root]: buggy },
        config: bound(focusedConfig),
      });
      return result;
    },
    match: (trace, traceConfig = config) =>
      conform({
        root,
        modules: { [root]: source },
        config: traceConfig,
        trace,
        hidden: 0,
        limit: 5,
      }),
  };
}
