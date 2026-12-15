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

const VERSIONED_EVIDENCE = '"evidence": ["wire.fence", "storage.trace"]';
const staleClause = (id: string): Change => ({
  input: "ledger",
  original: `"id": "${id}"`,
  replacement: `"id": "${id}-stale"`,
  errors: ["review changed or unmapped BDP obligations", id],
});
const versionedEvidence = (evidence: string, error: string): Change => ({
  input: "ledger",
  original: VERSIONED_EVIDENCE,
  replacement: `"evidence": ${evidence}`,
  errors: [error],
});

describe("pinned BDP artifacts", () => {
  it("accepts the pinned artifacts with their ledger, evidence and profiles", () => {
    const result = runChecker();
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it.each(["core.lumen.md", "core.lumen"])(
    "rejects changed %s bytes before reading any extracted obligations",
    (source) => {
      const copy = mkdtempSync(join(tmpdir(), "typegraph-bdp-pin-"));
      try {
        cpSync(conformanceFile("upstream/"), copy, { recursive: true });
        appendFileSync(join(copy, source), "\n// Drift witness\n");
        const result = runChecker({ upstream: copy });
        expect(result.status).toBe(1);
        expect(result.stderr).toContain(`${source} SHA-256 drift`);
      } finally {
        rmSync(copy, { recursive: true, force: true });
      }
    },
  );

  it.each<[string, Change]>([
    [
      "a stale requirement",
      staleClause("req:principal-display-name-not-identity"),
    ],
    ["a stale declaration clause", staleClause("lumen:EnumerateCaps:sort")],
    ["a stale HTTP status row", staleClause("http:D.8:d8-422-membership")],
    [
      "a clause with no evidence",
      versionedEvidence(
        "[]",
        "BDP obligation ledger has invalid JSON or an invalid shape",
      ),
    ],
    [
      "unregistered clause evidence",
      versionedEvidence(
        '["wire.unregistered"]',
        "unknown evidence wire.unregistered",
      ),
    ],
    [
      "evidence that runs on no implementation the clause binds",
      versionedEvidence(
        '["nicia.hidden"]',
        "the evidence for req:rev-opaque runs on no implementation it binds",
      ),
    ],
    [
      "an exception for an implementation the clause does not bind",
      {
        input: "ledger",
        original: VERSIONED_EVIDENCE,
        replacement: `${VERSIONED_EVIDENCE}, "exceptions": {"nicia": {"status": "gap", "reason": "Stale."}}`,
        errors: [
          "req:rev-opaque has a stale gap exception for Nicia, whose outcome is not-applicable",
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
          "evidence wire.number-property must identify one collected Vitest test",
        ],
      },
    ],
  ])("rejects %s", (_case, { errors, ...change }) => {
    const result = withChangedFile(change);
    expect(result.status).toBe(1);
    for (const error of errors) expect(result.stderr).toContain(error);
  });
});
