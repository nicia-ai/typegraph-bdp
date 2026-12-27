import { readFileSync } from "node:fs";

import { z } from "zod";

import { jsonValueSchema } from "../../src/contracts.ts";
import { parseJsonWith } from "../../src/parsing.ts";
import { type Pin, pinSchema } from "./conformance-bundle.ts";

// The conformance model shared by the suite and `scripts/check-bdp-pin.mjs`:
// which implementations exist, what each advertises, where each registered check
// runs, and the outcome each ledger obligation has on each implementation.

export const implementations = [
  "sqlite",
  "pglite",
  "postgres",
  "durable-object",
  "nicia",
  "graph",
] as const;
const implementationSchema = z.enum(implementations);
export type Implementation = z.infer<typeof implementationSchema>;

export const nonblank = z.string().trim().min(1);
const sha1 = z.string().regex(/^[0-9a-f]{40}$/u);
const sha256 = z.string().regex(/^[0-9a-f]{64}$/u);

// Conditions under which an implementation cannot run a check that applies to it.
const limitSchema = z.enum([
  "concurrent-stores",
  "absent-accept",
  "empty-headers",
  "read-receipts",
  "record-bodies",
]);
type Limit = z.infer<typeof limitSchema>;

// What a check or clause requires of a scope, in terms of what it serves: a
// scope trait `scope.revisionModel=versioned`, an intrinsic `intrinsic:changes` or
// one of its features `intrinsic:changes.sse`, or an operation listed in its index,
// `operation:core/create`. Alternatives separated by `|` meet a requirement
// together.
const TERM = String.raw`scope\.[A-Za-z]+(?:=[A-Za-z0-9-]+)?|intrinsic:[a-z]+(?:\.[A-Za-z]+)?|operation:[a-z]+\/[a-z][A-Za-z]*`;
const requirementSchema = z
  .string()
  .regex(new RegExp(`^(?:${TERM})(?:\\|(?:${TERM}))*$`, "u"));

// What an implementation serves, which the shared suite checks against what
// each harness's scope reflects.
const operationNames = z
  .array(z.string().regex(/^[a-z]+\/[a-z][A-Za-z]*$/u))
  .readonly();
const profileSchema = z
  .strictObject({
    name: nonblank,
    capabilities: z
      .strictObject({
        scope: z.record(z.string(), jsonValueSchema).readonly(),
        intrinsics: z
          .record(z.string(), z.record(z.string(), jsonValueSchema).readonly())
          .readonly(),
      })
      .readonly(),
    operations: operationNames,
    // Those of the implementation's own package, which BDP does not publish.
    ownOperations: operationNames.optional(),
    limits: z.partialRecord(limitSchema, nonblank).readonly(),
    // An environment variable without which this implementation's checks are not collected.
    gate: z
      .string()
      .regex(/^[A-Z][A-Z0-9_]*$/u)
      .optional(),
  })
  .readonly();
export type Profile = z.infer<typeof profileSchema>;
export const profilesSchema = z
  .record(implementationSchema, profileSchema)
  .readonly();
export type Profiles = z.infer<typeof profilesSchema>;

const limits = z.array(limitSchema).nonempty().readonly().optional();
// A case of the shared HTTP suite runs on every implementation that meets its
// requirements. Its title says what it observes.
const suiteEntrySchema = z
  .strictObject({
    case: nonblank,
    requires: z.array(requirementSchema).readonly(),
    limits,
    // The line of a pinned rule that no requirement heading holds, for a case
    // that witnesses no clause.
    rule: z
      .string()
      .regex(/^[a-z0-9-]+\.lumen\.md:[1-9][0-9]*$/u)
      .optional(),
  })
  .readonly();
// Any other test witnesses the implementations it names; `{name}` in its name
// stands for each implementation's profile name.
const namedEntrySchema = z
  .strictObject({
    file: z.string().regex(/^test\/unit\/[a-z0-9-]+\.test\.ts$/u),
    test: nonblank,
    implementations: z.array(implementationSchema).nonempty().readonly(),
    limits,
  })
  .readonly();
const evidenceEntrySchema = z.union([suiteEntrySchema, namedEntrySchema]);
export type EvidenceEntry = z.infer<typeof evidenceEntrySchema>;
export type SuiteEntry = z.infer<typeof suiteEntrySchema>;
const evidenceIdSchema = z.string().regex(/^[a-z][a-z0-9.-]+$/u);
export const registrySchema = z
  .record(evidenceIdSchema, evidenceEntrySchema)
  .readonly();
export type Registry = z.infer<typeof registrySchema>;

export const SUITE_FILE = "test/unit/conformance.test.ts";
export const suiteName = (profile: Profile): string =>
  `BDP conformance on ${profile.name}`;

export function isSuiteEntry(entry: EvidenceEntry): entry is SuiteEntry {
  return "case" in entry;
}

function meetsTerm(profile: Profile, wanted: string): boolean {
  const { capabilities, operations } = profile;
  if (wanted.startsWith("operation:"))
    return operations.includes(wanted.slice("operation:".length));
  if (wanted.startsWith("intrinsic:")) {
    const [name = "", feature] = wanted.slice("intrinsic:".length).split(".");
    const intrinsic = Object.entries(capabilities.intrinsics).find(
      ([key]) => key === name,
    )?.[1];
    if (intrinsic === undefined) return false;
    if (feature === undefined) return true;
    const value = Object.entries(intrinsic).find(([key]) => key === feature);
    return value !== undefined && value[1] !== false;
  }
  const [path = "", expected] = wanted.slice("scope.".length).split("=");
  const value = Object.entries(capabilities.scope).find(
    ([key]) => key === path,
  )?.[1];
  if (expected === undefined) return value !== undefined && value !== false;
  return (
    (typeof value === "string" || typeof value === "boolean") &&
    String(value) === expected
  );
}

// The first requirement the profile does not meet.
function unmetRequirement(
  profile: Profile,
  requires: ReadonlyArray<string>,
): string | undefined {
  return requires.find(
    (terms) => !terms.split("|").some((one) => meetsTerm(profile, one)),
  );
}

const describeUnmet = (profile: Profile, terms: string): string =>
  `${profile.name} does not offer ${terms}.`;

export type Applicability =
  | Readonly<{ kind: "runs" }>
  | Readonly<{ kind: "inapplicable" }>
  | Readonly<{ kind: "limited"; reason: string }>;

export function applicability(
  input: Readonly<{
    entry: EvidenceEntry;
    implementation: Implementation;
    profiles: Profiles;
  }>,
): Applicability {
  const { entry, implementation, profiles } = input;
  const profile = profiles[implementation];
  const applies =
    isSuiteEntry(entry) ?
      unmetRequirement(profile, entry.requires) === undefined
    : entry.implementations.includes(implementation);
  if (!applies) return { kind: "inapplicable" };
  const limit = entry.limits?.find((name: Limit) => name in profile.limits);
  const reason = limit === undefined ? undefined : profile.limits[limit];
  return reason === undefined ? { kind: "runs" } : { kind: "limited", reason };
}

// The full name Vitest collects for an entry on one implementation.
export function collectedName(entry: EvidenceEntry, profile: Profile): string {
  return isSuiteEntry(entry) ?
      `${suiteName(profile)} > ${entry.case}`
    : entry.test.replaceAll("{name}", profile.name);
}

const shortfall = z
  .strictObject({ status: z.enum(["partial", "gap"]), reason: nonblank })
  .readonly();
const located = {
  id: nonblank,
  source: nonblank,
  lines: z.tuple([z.int().positive(), z.int().positive()]).readonly(),
  sha256,
  // Every implementation that does not meet these is outside the obligation.
  requires: z.array(requirementSchema).nonempty().readonly().optional(),
  // Where one implementation's checks leave something else unverified.
  exceptions: z.partialRecord(implementationSchema, shortfall).optional(),
};
// What a clause still lacks.
const unfinished = { reason: nonblank };
const evidence = z.array(evidenceIdSchema).nonempty().readonly();
// The assessment of the registered checks wherever they run. `outside` marks a
// clause that binds no origin server.
const obligationSchema = z.discriminatedUnion("status", [
  z.strictObject({ ...located, status: z.literal("covered"), evidence }),
  z.strictObject({
    ...located,
    status: z.literal("partial"),
    evidence,
    ...unfinished,
  }),
  z.strictObject({ ...located, status: z.literal("gap"), ...unfinished }),
  z.strictObject({
    ...located,
    status: z.literal("outside"),
    reason: nonblank,
  }),
]);
export type Obligation = z.infer<typeof obligationSchema>;
export const ledgerSchema = z
  .strictObject({
    commit: sha1,
    obligations: z.array(obligationSchema.readonly()).nonempty().readonly(),
  })
  .readonly();

export const outcomeStatuses = [
  "covered",
  "partial",
  "gap",
  "not-applicable",
] as const;
export type Outcome =
  | Readonly<{ status: "covered"; evidence: ReadonlyArray<string> }>
  | Readonly<{
      status: "partial";
      evidence: ReadonlyArray<string>;
      reason: string;
    }>
  | Readonly<{ status: "gap" | "not-applicable"; reason: string }>;

// What the ledger states for one implementation: the assessment, narrowed to
// the checks that run there and lowered by any limit that stops one of them.
export function outcomeOf(
  input: Readonly<{
    obligation: Obligation;
    implementation: Implementation;
    registry: Registry;
    profiles: Profiles;
  }>,
): Outcome {
  const { obligation, implementation, registry, profiles } = input;
  const profile = profiles[implementation];
  const computed = boundOutcome(obligation, profile, (id) => {
    const entry = registry[id];
    if (entry === undefined)
      throw new TypeError(`${obligation.id} names unknown evidence ${id}`);
    return applicability({ entry, implementation, profiles });
  });
  const exception = obligation.exceptions?.[implementation];
  if (exception === undefined) return computed;
  const lowered = lower(computed, exception);
  if (lowered === undefined)
    throw new TypeError(
      `${obligation.id} has a stale ${exception.status} exception for ${profile.name}, whose outcome is ${computed.status}`,
    );
  return lowered;
}

function boundOutcome(
  obligation: Obligation,
  profile: Profile,
  applies: (id: string) => Applicability,
): Outcome {
  if (obligation.status === "outside")
    return { status: "not-applicable", reason: obligation.reason };
  const unmet = unmetRequirement(profile, obligation.requires ?? []);
  return unmet === undefined ?
      assessed(obligation, applies)
    : { status: "not-applicable", reason: describeUnmet(profile, unmet) };
}

// An exception restates what one implementation's checks leave unverified; it
// may not claim more than the checks that run there support.
function lower(
  computed: Outcome,
  exception: z.infer<typeof shortfall>,
): Outcome | undefined {
  const { reason } = exception;
  if (exception.status === "gap")
    return computed.status === "not-applicable" ?
        undefined
      : { status: "gap", reason };
  return computed.status === "covered" || computed.status === "partial" ?
      { status: "partial", evidence: computed.evidence, reason }
    : undefined;
}

function assessed(
  obligation: Exclude<Obligation, Readonly<{ status: "outside" }>>,
  applies: (id: string) => Applicability,
): Outcome {
  if (obligation.status === "gap")
    return { status: "gap", reason: obligation.reason };
  const checks = obligation.evidence.map((id) => ({ id, ...applies(id) }));
  const running = checks.flatMap((check) =>
    check.kind === "runs" ? [check.id] : [],
  );
  const limitReasons = [
    ...new Set(
      checks.flatMap((check) =>
        check.kind === "limited" ? [check.reason] : [],
      ),
    ),
  ];
  if (running.length === 0)
    return {
      status: "gap",
      reason: [
        "None of its registered checks runs here.",
        ...limitReasons,
      ].join(" "),
    };
  if (obligation.status === "covered" && limitReasons.length === 0)
    return { status: "covered", evidence: running };
  return {
    status: "partial",
    evidence: running,
    reason: [
      ...(obligation.status === "partial" ? [obligation.reason] : []),
      ...limitReasons,
    ].join(" "),
  };
}

function readConformance<S extends z.ZodType>(
  file: string,
  schema: S,
): z.output<S> {
  const parsed = parseJsonWith(
    readFileSync(new URL(`../../conformance/${file}`, import.meta.url), "utf8"),
    schema,
  );
  if (!parsed.ok) throw new TypeError(`conformance/${file}: ${parsed.error}`);
  return parsed.value;
}

export const readPin = (): Pin => readConformance("bdp-pin.json", pinSchema);
export const readProfiles = (): Profiles =>
  readConformance("implementations.json", profilesSchema);
export const readRegistry = (): Registry =>
  readConformance("evidence.json", registrySchema);
