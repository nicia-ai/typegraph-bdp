import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { z } from "zod";

import { parseJsonWith } from "../src/parsing.ts";
import {
  bundleFaults,
  pinSchema,
  readCatalog,
} from "../test/unit/conformance-bundle.ts";
import {
  applicability,
  collectedName,
  implementations,
  isSuiteEntry,
  ledgerSchema,
  nonblank,
  outcomeOf,
  outcomeStatuses,
  profilesSchema,
  registrySchema,
  SUITE_FILE,
  suiteName,
} from "../test/unit/conformance-model.ts";
import { harvest, hash } from "./bdp-harvest.mjs";
import { checkPackages } from "./generate-packages.mjs";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const vitest = fileURLToPath(
  new URL("vitest.mjs", import.meta.resolve("vitest/package.json")),
);
const listedTests = z
  .array(
    z
      .object({
        name: nonblank,
        file: nonblank,
      })
      .readonly(),
  )
  .readonly();

function readJson(text, schema, label) {
  const result = parseJsonWith(text, schema);
  if (!result.ok)
    assert.fail(
      `${label} has invalid JSON or an invalid shape: ${result.error}`,
    );
  return result.value;
}

// Reads a pinned directory, refusing bytes that differ from the pin.
function readPinned(directory, { commit, files }) {
  assert.equal(
    new Set(files.map(({ local }) => local)).size,
    files.length,
    "duplicate pinned artifact",
  );
  const contents = new Map(
    files.map((file) => {
      const bytes = readFileSync(join(directory, file.local));
      assert.equal(
        hash(bytes),
        file.sha256,
        `${file.local} SHA-256 drift from ${commit}`,
      );
      const blob = Buffer.concat([
        Buffer.from(`blob ${bytes.length}\0`),
        bytes,
      ]);
      assert.equal(
        hash(blob, "sha1"),
        file.gitBlob,
        `${file.local} Git blob drift`,
      );
      return [file.local, bytes.toString("utf8")];
    }),
  );
  const present = readdirSync(directory, {
    recursive: true,
    withFileTypes: true,
  })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(directory, join(entry.parentPath, entry.name)));
  assert.deepEqual(
    present.filter((local) => !contents.has(local)),
    [],
    "vendored artifact missing from the pin",
  );
  return contents;
}

// A profile, a check or a clause may name only what the pinned contract
// publishes: an intrinsic or one of its features, or an operation.
function checkRequirements({ ledger, registry, profiles, catalog }) {
  const published = new Set([
    ...catalog.intrinsics.map((name) => `intrinsic:${name}`),
    ...catalog.operations.map((name) => `operation:${name}`),
  ]);
  const named = [
    ...Object.values(profiles).flatMap(({ capabilities, operations }) => [
      ...Object.entries(capabilities.intrinsics).flatMap(([name, features]) => [
        `intrinsic:${name}`,
        ...Object.keys(features).map(
          (feature) => `intrinsic:${name}.${feature}`,
        ),
      ]),
      ...operations.map((name) => `operation:${name}`),
    ]),
    ...[
      ...ledger.obligations.flatMap(({ requires = [] }) => requires),
      ...Object.values(registry).flatMap((entry) => entry.requires ?? []),
    ]
      .flatMap((terms) => terms.split("|"))
      .filter((term) => /^(?:intrinsic|operation):/.test(term)),
  ];
  assert.deepEqual(
    [...new Set(named)].filter((term) => !published.has(term)),
    [],
    "named but not published by the pinned contract",
  );
}

// A case that witnesses no clause names the line of the unheaded rule it
// checks instead, which no clause may hold.
function checkRules({ ledger, registry, upstream }) {
  for (const [id, entry] of Object.entries(registry)) {
    if (!isSuiteEntry(entry) || entry.rule === undefined) continue;
    const [source, line] = entry.rule.split(":");
    const text = upstream.get(source);
    assert.ok(text !== undefined, `${id} names a rule in unpinned ${source}`);
    const at = Number(line);
    assert.ok(
      (text.split("\n")[at - 1] ?? "").trim() !== "",
      `${id} names no rule at ${entry.rule}`,
    );
    const holder = ledger.obligations.find(
      ({ source: held, lines: [first, last] }) =>
        held === source && first <= at && at <= last,
    );
    assert.ok(
      holder === undefined,
      `${id} names a rule the clause ${holder?.id} holds; cite the clause`,
    );
  }
}

function checkLedger(ledger, registry, profiles) {
  const used = new Set();
  const counts = Object.fromEntries(
    implementations.map((name) => [
      name,
      Object.fromEntries(outcomeStatuses.map((status) => [status, 0])),
    ]),
  );
  for (const obligation of ledger.obligations) {
    const evidence = "evidence" in obligation ? obligation.evidence : [];
    assert.equal(
      new Set(evidence).size,
      evidence.length,
      `duplicate evidence for ${obligation.id}`,
    );
    for (const id of evidence) {
      assert.ok(
        Object.hasOwn(registry, id),
        `unknown evidence ${id} for ${obligation.id}`,
      );
      used.add(id);
    }
    const outcomes = implementations.map((implementation) => {
      try {
        return outcomeOf({ obligation, implementation, registry, profiles });
      } catch (error) {
        return assert.fail(error instanceof Error ? error.message : error);
      }
    });
    for (const [index, outcome] of outcomes.entries())
      counts[implementations[index]][outcome.status]++;
    assert.ok(
      evidence.length === 0 ||
        outcomes.some(
          ({ status }) => status === "covered" || status === "partial",
        ),
      `the evidence for ${obligation.id} runs on no implementation it binds`,
    );
  }
  const ruled = (id) => {
    const entry = registry[id];
    return isSuiteEntry(entry) && entry.rule !== undefined;
  };
  assert.deepEqual(
    Object.keys(registry).filter((id) => !used.has(id) && !ruled(id)),
    [],
    "registered evidence witnesses no clause",
  );
  assert.deepEqual(
    [...used].filter(ruled),
    [],
    "evidence that witnesses a clause names an unheaded rule",
  );
  return counts;
}

// Each registered check must be collected exactly once for every implementation
// it runs on, and the shared suite may hold no case the registry does not name.
function checkCollection(registry, profiles) {
  const skipped = implementations.filter((name) => {
    const { gate } = profiles[name];
    return gate !== undefined && process.env[gate] === undefined;
  });
  const expected = Object.entries(registry).flatMap(([id, entry]) => {
    const file = isSuiteEntry(entry) ? SUITE_FILE : entry.file;
    const runs = implementations.filter(
      (implementation) =>
        applicability({ entry, implementation, profiles }).kind === "runs",
    );
    assert.ok(runs.length > 0, `evidence ${id} runs on no implementation`);
    return runs
      .filter((implementation) => !skipped.includes(implementation))
      .map((implementation) => ({
        id,
        file,
        name: collectedName(entry, profiles[implementation]),
      }));
  });
  const files = [...new Set([SUITE_FILE, ...expected.map(({ file }) => file)])];
  const manifest = execFileSync(
    process.execPath,
    [vitest, "list", "--no-staticParse", ...files, "--json"],
    { cwd: repoRoot, encoding: "utf8" },
  );
  const tests = readJson(manifest, listedTests, "Vitest test listing").map(
    ({ name, file }) => ({ name, file: relative(repoRoot, file) }),
  );
  for (const { id, file, name } of expected) {
    const matches = tests.filter(
      (test) => test.name === name && test.file === file,
    );
    assert.equal(
      matches.length,
      1,
      `evidence ${id} must identify one collected Vitest test: ${name}`,
    );
  }
  const prefixes = implementations.map(
    (name) => `${suiteName(profiles[name])} > `,
  );
  const unregistered = tests.filter(
    ({ name, file }) =>
      file === SUITE_FILE &&
      prefixes.some((prefix) => name.startsWith(prefix)) &&
      !expected.some((entry) => entry.name === name),
  );
  assert.deepEqual(unregistered, [], "unregistered conformance case");
  return { collected: new Set(expected.map(({ name }) => name)).size, skipped };
}

const upstreamDir = fileURLToPath(
  new URL("../conformance/upstream", import.meta.url),
);

// Each flag replaces one input, so a test can check an altered copy of it.
const {
  values: {
    upstream: dirname,
    ledger: obligationsPath,
    evidence: evidencePath,
    profiles: profilesPath,
  },
} = parseArgs({
  options: {
    upstream: { type: "string", default: upstreamDir },
    ledger: {
      type: "string",
      default: join(repoRoot, "conformance/obligations.json"),
    },
    evidence: {
      type: "string",
      default: join(repoRoot, "conformance/evidence.json"),
    },
    profiles: {
      type: "string",
      default: join(repoRoot, "conformance/implementations.json"),
    },
  },
});
const pin = readJson(
  readFileSync(join(repoRoot, "conformance/bdp-pin.json"), "utf8"),
  pinSchema,
  "BDP source lock",
);
const files = readPinned(dirname, pin);
assert.match(files.get("protocol.lumen.md"), /^status: candidate$/mu);
assert.deepEqual(bundleFaults({ pin, files }), [], "inconsistent bundle");
const catalog = readCatalog(files);
const requirements = harvest(
  pin.files
    .filter(({ role }) => role === "normative")
    .map(({ local }) => ({ local, text: files.get(local) })),
);
const ledger = readJson(
  readFileSync(obligationsPath, "utf8"),
  ledgerSchema,
  "BDP obligation ledger",
);
assert.equal(ledger.commit, pin.commit);
assert.deepEqual(
  ledger.obligations.map(({ id, source, lines, sha256 }) => ({
    id,
    source,
    lines,
    sha256,
  })),
  requirements,
  "review changed or unmapped BDP obligations",
);
const registry = readJson(
  readFileSync(evidencePath, "utf8"),
  registrySchema,
  "BDP evidence registry",
);
const profiles = readJson(
  readFileSync(profilesPath, "utf8"),
  profilesSchema,
  "BDP implementation profiles",
);
checkRequirements({ ledger, registry, profiles, catalog });
checkRules({ ledger, registry, upstream: files });
await checkPackages();
const counts = checkLedger(ledger, registry, profiles);
const collection = checkCollection(registry, profiles);
const outcomes = implementations.map((name) => {
  const count = counts[name];
  return `${profiles[name].name}: ${count.covered} covered, ${count.partial} partial, ${count.gap} gaps, ${count["not-applicable"]} not applicable`;
});
const skipped = collection.skipped.map(
  (name) =>
    `${profiles[name].name} checks not collected: ${profiles[name].gate} is unset\n`,
);
process.stdout.write(
  `BDP ${pin.profile} ${pin.stage} ${pin.commit}: ${pin.files.length} artifacts, ${requirements.length} obligations, ${catalog.operations.length} operations verified\n` +
    outcomes.map((line) => `${line}\n`).join("") +
    `${Object.keys(registry).length} registered checks ${collection.collected} collected tests\n` +
    skipped.join(""),
);
