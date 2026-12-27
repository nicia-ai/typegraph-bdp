import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { bundleFaults } from "./conformance-bundle.ts";
import { readPin } from "./conformance-model.ts";

const checker = fileURLToPath(
  new URL("../../scripts/check-bdp-pin.mjs", import.meta.url),
);
const conformanceFile = (name: string): string =>
  fileURLToPath(new URL(`../../conformance/${name}`, import.meta.url));

type CheckerInput = "upstream" | "ledger" | "evidence" | "profiles";
function runChecker(inputs: Partial<Record<CheckerInput, string>> = {}) {
  const flags = Object.entries(inputs).map(
    ([name, path]) => `--${name}=${path}`,
  );
  return spawnSync(process.execPath, [checker, ...flags], { encoding: "utf8" });
}

// One input replaced by an altered copy, and what the checker must report.
type Change = Readonly<{
  input: Exclude<CheckerInput, "upstream">;
  original: string;
  replacement: string;
  errors: ReadonlyArray<string>;
}>;

function withChangedFile(
  options: Omit<Change, "errors">,
): ReturnType<typeof runChecker> {
  const path = conformanceFile(
    {
      ledger: "obligations.json",
      evidence: "evidence.json",
      profiles: "implementations.json",
    }[options.input],
  );
  const copy = mkdtempSync(join(tmpdir(), "typegraph-bdp-ledger-"));
  try {
    const contents = readFileSync(path, "utf8");
    expect(contents).toContain(options.original);
    const alternate = join(copy, "alternate.json");
    writeFileSync(
      alternate,
      contents.replace(options.original, options.replacement),
    );
    return runChecker({ [options.input]: alternate });
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
}

const REVISION_EVIDENCE = `"evidence": [
        "suite.revisions",
        "core-writes.mints-no-revision-for-state",
        "storage.keeps-every-descriptor-revision-ever"
      ]`;
const staleClause = (id: string): Change => ({
  input: "ledger",
  original: `"id": "${id}"`,
  replacement: `"id": "${id}-stale"`,
  errors: ["review changed or unmapped BDP obligations", id],
});
const revisionEvidence = (evidence: string, error: string): Change => ({
  input: "ledger",
  original: REVISION_EVIDENCE,
  replacement: `"evidence": ${evidence}`,
  errors: [error],
});

describe("pinned BDP artifacts", () => {
  it("accepts the pinned artifacts with their ledger, evidence and profiles", () => {
    const result = runChecker();
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it.each<[string, string, string]>([
    [
      "a changed source",
      "protocol.lumen.md",
      "protocol.lumen.md SHA-256 drift",
    ],
    [
      "a changed bundle file",
      "combined/operations.json",
      "combined/operations.json SHA-256 drift",
    ],
    [
      "a file the pin does not list",
      "unpinned.md",
      "vendored artifact missing from the pin",
    ],
  ])("rejects %s", (_case, file, error) => {
    const copy = mkdtempSync(join(tmpdir(), "typegraph-bdp-pin-"));
    try {
      cpSync(conformanceFile("upstream/"), copy, { recursive: true });
      appendFileSync(join(copy, file), "\n");
      const result = runChecker({ upstream: copy });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(error);
    } finally {
      rmSync(copy, { recursive: true, force: true });
    }
  });

  it.each<[string, Change]>([
    ["a stale Protocol requirement", staleClause("pin-resolution")],
    ["a stale Stdlib requirement", staleClause("count-predicate")],
    [
      "a clause that requires an operation nobody publishes",
      {
        input: "ledger",
        original: '"requires": ["operation:stdlib/count"]',
        replacement: '"requires": ["operation:stdlib/total"]',
        errors: [
          "named but not published by the pinned contract",
          "operation:stdlib/total",
        ],
      },
    ],
    [
      "a profile that offers an intrinsic nobody publishes",
      {
        input: "profiles",
        original: '"call": {}',
        replacement: '"calls": {}',
        errors: [
          "named but not published by the pinned contract",
          "intrinsic:calls",
        ],
      },
    ],
    [
      "a case that names an unheaded rule a clause holds",
      {
        input: "evidence",
        original: '"suite.action-fence": {',
        replacement: '"suite.action-fence": { "rule": "protocol.lumen.md:375",',
        errors: ["names a rule the clause url-action-fence holds"],
      },
    ],
    [
      "a case that names a rule outside the pinned sources",
      {
        input: "evidence",
        original: '"rule": "protocol.lumen.md:897"',
        replacement: '"rule": "nowhere.lumen.md:897"',
        errors: ["names a rule in unpinned nowhere.lumen.md"],
      },
    ],
    [
      "a registered check that witnesses no clause",
      revisionEvidence(
        '["suite.revisions", "storage.keeps-every-descriptor-revision-ever"]',
        "registered evidence witnesses no clause",
      ),
    ],
    [
      "a clause with no evidence",
      revisionEvidence(
        "[]",
        "BDP obligation ledger has invalid JSON or an invalid shape",
      ),
    ],
    [
      "unregistered clause evidence",
      revisionEvidence(
        '["wire.unregistered"]',
        "unknown evidence wire.unregistered",
      ),
    ],
    [
      "evidence that runs on no implementation the clause binds",
      revisionEvidence(
        '["nicia.refuses-pinned-read-at-unversioned"]',
        "the evidence for rev-changes-with-state runs on no implementation it binds",
      ),
    ],
    [
      "an exception for an implementation the clause does not bind",
      {
        input: "ledger",
        original: REVISION_EVIDENCE,
        replacement: `${REVISION_EVIDENCE}, "exceptions": {"nicia": {"status": "gap", "reason": "Stale."}}`,
        errors: [
          "rev-changes-with-state has a stale gap exception for Nicia, whose outcome is not-applicable",
        ],
      },
    ],
    [
      "a profile that no longer matches the cases the suite collects",
      {
        input: "profiles",
        original: '"name": "graph scope",',
        replacement: '"name": "graph scope", "gate": "BDP_TEST_UNSET_GATE",',
        errors: ["unregistered conformance case"],
      },
    ],
    [
      "an evidence registry entry whose test is absent from Vitest collection",
      {
        input: "evidence",
        original: "preserves the value of accepted decimal wire tokens",
        replacement: "nonexistent decimal property",
        errors: [
          "evidence wire-regressions.preserves-value-accepted-decimal-wire must identify one collected Vitest test",
        ],
      },
    ],
  ])("rejects %s", (_case, { errors, ...change }) => {
    const result = withChangedFile(change);
    expect(result.status).toBe(1);
    for (const error of errors) expect(result.stderr).toContain(error);
  });
});

describe("the published package bundle", () => {
  const pin = readPin();
  const files = new Map(
    pin.files.map(({ local }) => [
      local,
      readFileSync(conformanceFile(`upstream/${local}`), "utf8"),
    ]),
  );

  it("agrees with its manifest, its sources and itself", () => {
    expect(bundleFaults({ pin, files })).toStrictEqual([]);
  });

  it.each<[string, string, string, string, string]>([
    [
      "a profile other than the pinned one",
      "combined/manifest.json",
      '"rc7-model-experiment"',
      '"rc8"',
      "the bundle's profile is rc8, not rc7-model-experiment",
    ],
    [
      "a manifest built from another source",
      "combined/manifest.json",
      '"specs/src/protocol.lumen.md": "0ef',
      '"specs/src/protocol.lumen.md": "1ef',
      "the manifest and the pin disagree on source specs/src/protocol.lumen.md",
    ],
    [
      "a manifest that omits a payload",
      "combined/manifest.json",
      '"core.yaml"',
      '"other.yaml"',
      "the manifest and the pin disagree on payload core.yaml",
    ],
    [
      "an operation whose arguments have no schema",
      "combined/operations.json",
      '"#/$defs/core.show.arguments"',
      '"#/$defs/core.show.absent"',
      "the bundle names an undefined schema core.show.absent",
    ],
    [
      "an operation filed under another member name",
      "combined/operations.json",
      '"memberName": "count"',
      '"memberName": "total"',
      "operation stdlib/count disagrees with its package or member name",
    ],
    [
      "a Problem code its source does not declare",
      "combined/set1.schema.json",
      '"upstream-failure"',
      '"upstream-fault"',
      "the schema's ProblemCode differs from its declaration",
    ],
  ])("detects %s", (_case, local, original, replacement, fault) => {
    const contents = files.get(local) ?? "";
    expect(contents).toContain(original);
    const altered = new Map(files).set(
      local,
      contents.replace(original, () => replacement),
    );
    expect(bundleFaults({ pin, files: altered })).toContain(fault);
  });
});
