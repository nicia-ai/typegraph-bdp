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

// Runs the checker with one input replaced by an altered copy.
function withChangedFile(
  options: Readonly<{
    input: Exclude<CheckerInput, "upstream">;
    original: string;
    replacement: string;
  }>,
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

describe("pinned BDP artifacts", () => {
  it("checks the exact source census and its generated operation projections", () => {
    const result = runChecker();
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(
      "153 obligations, 13 operation projections verified",
    );
    expect(result.stdout).toMatch(
      /^SQLite: \d+ covered, \d+ partial, \d+ gaps, \d+ not applicable$/mu,
    );
    expect(result.stdout).toMatch(
      /^\d+ registered checks, \d+ collected tests$/mu,
    );
  });

  it("rejects changed normative source bytes before reading any extracted obligations", () => {
    const copy = mkdtempSync(join(tmpdir(), "typegraph-bdp-pin-"));
    try {
      cpSync(conformanceFile("upstream/"), copy, { recursive: true });
      appendFileSync(join(copy, "core.lumen"), "\n// Drift witness\n");
      const result = runChecker({ upstream: copy });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("core.lumen SHA-256 drift");
    } finally {
      rmSync(copy, { recursive: true, force: true });
    }
  });

  it.each([
    "lumen:Principal:1",
    "lumen:TypeDef:2",
    "http:D.8:d8-422-membership",
  ])(
    "rejects a stale nested clause %s even when source bytes are pinned",
    (id) => {
      const result = withChangedFile({
        input: "ledger",
        original: `"id": "${id}"`,
        replacement: `"id": "${id}-stale"`,
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        "review changed or unmapped BDP obligations",
      );
      expect(result.stderr).toContain(id);
    },
  );

  it.each([
    {
      evidence: "[]",
      error: "BDP obligation ledger has invalid JSON or an invalid shape",
    },
    {
      evidence: '["wire.unregistered"]',
      error: "unknown evidence wire.unregistered",
    },
    {
      evidence: '["nicia.hidden"]',
      error: "the evidence for lumen:Rev:1 runs on no implementation it binds",
    },
  ])(
    "rejects ledger evidence $evidence for a versioned-only clause",
    ({ evidence, error }) => {
      const result = withChangedFile({
        input: "ledger",
        original: '"evidence": ["wire.fence", "storage.trace"]',
        replacement: `"evidence": ${evidence}`,
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(error);
    },
  );

  it("rejects an exception for an implementation the clause does not bind", () => {
    const result = withChangedFile({
      input: "ledger",
      original: '"evidence": ["wire.fence", "storage.trace"]',
      replacement:
        '"evidence": ["wire.fence", "storage.trace"], "exceptions": {"nicia": {"status": "gap", "reason": "Stale."}}',
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "lumen:Rev:1 has a stale gap exception for Nicia, whose outcome is not-applicable",
    );
  });

  it("rejects a profile that no longer matches the cases the suite collects", () => {
    const result = withChangedFile({
      input: "profiles",
      original: '"name": "graph scope",',
      replacement: '"name": "graph scope", "gate": "BDP_TEST_UNSET_GATE",',
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("unregistered conformance case");
  });

  it("rejects an evidence registry entry whose test is absent from Vitest collection", () => {
    const result = withChangedFile({
      input: "evidence",
      original: "preserves the value of accepted decimal wire tokens",
      replacement: "nonexistent decimal property",
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "evidence wire.number-property must identify one collected Vitest test",
    );
  });
});
