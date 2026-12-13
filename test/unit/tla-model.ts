import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import {
  check,
  type CheckResult,
  conform,
  type ConformResult,
  type Observation,
  type ProjectedGraph,
} from "everystate";
import { describe, expect, it } from "vitest";

import { AppError } from "../../src/errors.ts";
import { requireDefined } from "../../src/result.ts";

type Edit = Readonly<{ before: string; after: string }>;

// A bug the invariant or action property `name` must catch. `alongside` holds
// further edits for a bug that spans several actions.
export type Mutation = Edit &
  Readonly<{ name: string; alongside?: ReadonlyArray<Edit> }>;

// Values for constants the configuration sets, such as a trace's wider bounds.
export type Constants = Readonly<Record<string, number>>;

// An API or port's operations, each mapped to the spec actions it can take.
export type ActionMap = Readonly<
  Record<string, string | ReadonlyArray<string>>
>;

// Types an action map over every operation `K` names, so a new operation
// fails to compile until it is mapped.
export type ActionsOf<K extends PropertyKey> = Readonly<
  Record<K, ReadonlyArray<string>>
>;

export type TlaModel = Readonly<{
  root: string;
  source: string;
  explore: () => CheckResult;
  // The reachable state graph merged on the values of one variable.
  project: (variable: string) => ProjectedGraph;
  checkMutant: (mutation: Mutation, constants?: Constants) => CheckResult;
  // What `checkMutant` finds when the mutant's invariant or property catches it.
  caught: (mutation: Mutation) => Pick<CheckResult, "status" | "name">;
  // Checks a trace under the constants the model was opened with, unless
  // others are given.
  match: (trace: Observation[], constants?: Constants) => Verdict;
}>;

// How a trace fared, and the full diagnosis when it does not conform cleanly.
export type Verdict = Pick<ConformResult, "status" | "matched" | "ignored"> &
  Partial<ConformResult>;

export const conforms = (trace: ReadonlyArray<Observation>): Verdict => ({
  status: "conforms",
  matched: trace.length,
  ignored: 0,
});

function withConstants(config: string, constants: Constants): string {
  let bounded = config;
  for (const [name, value] of Object.entries(constants)) {
    const line = new RegExp(`^(\\s*${name} = )\\d+$`, "mu");
    expect(bounded, `The configuration sets no ${name}`).toMatch(line);
    bounded = bounded.replace(line, `$1${String(value)}`);
  }
  return bounded;
}

// Keeps only the invariant or property a mutant must violate.
function focus(config: string, name: string): string {
  return config
    .split("\n")
    .filter(
      (line) =>
        !/^(?:INVARIANT|PROPERTY) /u.test(line) || line.endsWith(` ${name}`),
    )
    .join("\n");
}

// The check result that shows the configuration's `name` caught a mutant.
function violation(
  config: string,
  name: string,
): Pick<CheckResult, "status" | "name"> {
  const kind = requireDefined(
    new RegExp(`^(INVARIANT|PROPERTY) ${name}$`, "mu").exec(config)?.[1],
    `The configuration checks no ${name}`,
  );
  return {
    name,
    status: kind === "INVARIANT" ? "invariant" : "action-property",
  };
}

export function tlaModel(
  root: string,
  traceConstants: Constants = {},
): TlaModel {
  const specs = resolve(import.meta.dirname, "../../specs");
  const source = readFileSync(resolve(specs, `${root}.tla`), "utf8");
  const config = readFileSync(resolve(specs, `${root}.cfg`), "utf8");
  const match = (trace: Observation[], constants = traceConstants) => {
    const result = conform({
      root,
      modules: { [root]: source },
      config: withConstants(config, constants),
      trace,
      hidden: 0,
      limit: 5,
    });
    const { status, matched, ignored, notes } = result;
    // A pass with notes leaves something open, such as a violation in only
    // some of the behaviours the trace matches, so it is not a clean pass.
    return status === "conforms" && notes === undefined ?
        { status, matched, ignored }
      : result;
  };
  return {
    root,
    source,
    explore: () => check({ root, modules: { [root]: source }, config }).result,
    project: (variable) =>
      requireDefined(
        check({ root, modules: { [root]: source }, config, graph: variable })
          .graph,
        `${root} projects no graph on ${variable}`,
      ),
    checkMutant(mutation, constants = {}) {
      const { name, alongside = [] } = mutation;
      let buggy = source;
      for (const { before, after } of [mutation, ...alongside]) {
        const edited = buggy.replace(before, after);
        expect(edited, `Mutation ${name} edits ${before}`).not.toBe(buggy);
        buggy = edited;
      }
      return check({
        root,
        modules: { [root]: buggy },
        config: withConstants(focus(config, name), constants),
      }).result;
    },
    caught: ({ name }) => violation(config, name),
    match,
  };
}

// The actions named in the disjuncts of the spec's Next.
function nextActions(source: string): ReadonlySet<string> {
  const body = requireDefined(
    /^Next ==\n(?<body>(?: .*\n)+)/mu.exec(source)?.groups?.["body"],
    "Next is not defined",
  );
  return new Set(
    [...body.matchAll(/(?:\\\/|:)\s+([A-Z]\w*)/gu)].flatMap(([, action]) =>
      action === undefined ? [] : [action],
    ),
  );
}

// A mutant the configuration's bounds miss: it passes under `passes` and
// violates its invariant or property under `fails`.
export type BoundedMutation = Readonly<{
  title: string;
  mutation: Mutation;
  passes: Constants;
  fails: Constants;
}>;

// The model layers every spec keeps: an exhaustive check of the configured
// bounds, API and port operations that cover Next exactly, and a mutant that
// each invariant and property rejects.
export function describeModelChecks(
  options: Readonly<{
    model: TlaModel;
    distinct: number;
    actionMaps: ReadonlyArray<ActionMap>;
    mutations: ReadonlyArray<Mutation>;
    boundedMutations?: ReadonlyArray<BoundedMutation>;
  }>,
): void {
  const { model, distinct, actionMaps, mutations } = options;
  describe(`${model.root} model`, () => {
    it(`exhausts ${String(distinct)} distinct states`, () => {
      expect(model.explore()).toMatchObject({
        status: "ok",
        queue: 0,
        distinct,
      });
    });

    it("maps every API and port operation onto exactly the actions of Next", () => {
      const mapped = new Set(
        actionMaps.flatMap((map) => Object.values(map).flat()),
      );
      expect(mapped).toEqual(nextActions(model.source));
      for (const action of mapped)
        expect(model.source).toMatch(
          new RegExp(`^${action}(?:\\(.*\\))? ==`, "mu"),
        );
    });

    it.each(mutations)("rejects a mutant with $name ($after)", (mutation) => {
      expect(model.checkMutant(mutation)).toMatchObject(model.caught(mutation));
    });

    for (const { title, mutation, passes, fails } of options.boundedMutations ??
      []) {
      it(title, () => {
        expect(model.checkMutant(mutation, passes)).toMatchObject({
          status: "ok",
          queue: 0,
        });
        expect(model.checkMutant(mutation, fails)).toMatchObject(
          model.caught(mutation),
        );
      });
    }
  });
}

// Code a test drives one step at a time hands control back through this: the
// test's `run` returns once the code calls `arrive`, or rethrows what it passed
// to `fail`.
export type Handoff = Readonly<{
  run: (kick: () => void) => Promise<void>;
  arrive: () => void;
  fail: (cause: unknown) => void;
}>;

export function handoff(name: string): Handoff {
  let arrival: PromiseWithResolvers<void> | undefined;
  let failure: unknown;
  return {
    async run(kick) {
      arrival = Promise.withResolvers();
      kick();
      await arrival.promise;
      arrival = undefined;
      if (failure !== undefined)
        throw new AppError("internal", `${name} failed`, { cause: failure });
    },
    arrive: () => arrival?.resolve(),
    fail(cause) {
      failure = cause;
      arrival?.resolve();
    },
  };
}

// What was observed before is still there, in order, at the front.
export function expectExtends<T>(
  earlier: ReadonlyArray<T>,
  later: ReadonlyArray<T>,
  what: string,
): void {
  expect(later.slice(0, earlier.length), `${what} kept`).toEqual(earlier);
}
