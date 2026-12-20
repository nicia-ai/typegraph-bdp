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
const limitSchema = z.enum(["concurrent-stores"]);
type Limit = z.infer<typeof limitSchema>;

// A check requires what the served capabilities advertise: `core.create` is met
// by a value other than `false`, `scope.revisionModel=versioned` by that value.
// A ledger clause requires a scope trait, or something the implementation is to
// offer under the pinned contract: the optional intrinsic `basis:changes`, the
// operation `operation:core/create`, or `packages`. Alternatives separated by
// `|` meet a requirement together.
const trait = String.raw`scope(?:\.[A-Za-z]+)+(?:=[A-Za-z0-9-]+)?`;
const served = String.raw`core(?:\.[A-Za-z]+)+(?:=[A-Za-z0-9-]+)?`;
const targeted = String.raw`basis:[a-z]+|operation:[a-z]+\/[a-z]+|packages`;
const requirement = (term: string) =>
  z.string().regex(new RegExp(`^(?:${term})(?:\\|(?:${term}))*$`, "u"));
const checkRequirementSchema = requirement(`${trait}|${served}`);
const clauseRequirementSchema = requirement(`${trait}|${targeted}`);

// What an implementation is to offer under the pinned contract beyond what that
// contract requires of every scope.
const targetSchema = z
  .strictObject({
    basis: z.array(nonblank).readonly(),
    operations: z.array(nonblank).readonly(),
    packages: z.boolean(),
  })
  .readonly();

const profileSchema = z
  .strictObject({
    name: nonblank,
    capabilities: z.record(z.string(), jsonValueSchema).readonly(),
    target: targetSchema,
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

const observation = nonblank;
// A check that witnesses only the contract still served, and retires with it.
const contract = z.literal("served").optional();
const limits = z.array(limitSchema).nonempty().readonly().optional();
// A case of the shared HTTP suite runs on every implementation that meets its requirements.
const suiteEntrySchema = z
  .strictObject({
    case: nonblank,
    requires: z.array(checkRequirementSchema).readonly(),
    limits,
    contract,
    observation,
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
    contract,
    observation,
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

function advertised(capabilities: Profile["capabilities"], path: string) {
  let value: unknown = capabilities;
  for (const key of path.split(".")) {
    if (typeof value !== "object" || value === null || Array.isArray(value))
      return undefined;
    value = Object.entries(value).find(([name]) => name === key)?.[1];
  }
  return value;
}

function meetsTerm(profile: Profile, term: string): boolean {
  const { target, capabilities } = profile;
  if (term === "packages") return target.packages;
  if (term.startsWith("basis:"))
    return target.basis.some((name) => `basis:${name}` === term);
  if (term.startsWith("operation:"))
    return target.operations.some((name) => `operation:${name}` === term);
  const [path = "", expected] = term.split("=");
  const value = advertised(capabilities, path);
  if (expected === undefined) return value !== undefined && value !== false;
  return (
    (typeof value === "string" || typeof value === "boolean") &&
    String(value) === expected
  );
}

// The first requirement the profile does not meet.
export function unmetRequirement(
  profile: Profile,
  requires: ReadonlyArray<string>,
): string | undefined {
  return requires.find(
    (terms) => !terms.split("|").some((term) => meetsTerm(profile, term)),
  );
}

function describeUnmet(profile: Profile, terms: string): string {
  return terms.startsWith("scope.") ?
      `${profile.name} does not advertise ${terms}.`
    : `${profile.name} is not to offer ${terms}.`;
}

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
  requires: z.array(clauseRequirementSchema).nonempty().readonly().optional(),
  // Where one implementation's checks leave something else unverified.
  exceptions: z.partialRecord(implementationSchema, shortfall).optional(),
};
// What a clause still lacks, and the migration plan phase that supplies it.
const unfinished = { phase: z.int().min(1).max(8), reason: nonblank };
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

// One definition of the served Core JSON Schema, as a validator.
export function coreSchema(definition: string): z.ZodType {
  const core = readConformance(
    "served/core.schema.json",
    z.looseObject({ $defs: z.record(z.string(), z.looseObject({})) }),
  );
  return z.fromJSONSchema({ ...core, $ref: `#/$defs/${definition}` });
}

export const readPin = (): Pin => readConformance("bdp-pin.json", pinSchema);
export const readProfiles = (): Profiles =>
  readConformance("implementations.json", profilesSchema);
export const readRegistry = (): Registry =>
  readConformance("evidence.json", registrySchema);
