// Each modeled protocol registers its model checks and trace conformance here.
import "./commit-race-conformance.ts";
import "./data-dir-lock-conformance.ts";
import "./import-transfer-conformance.ts";
import "./pagination-conformance.ts";
import "./reply-claim-conformance.ts";
import "./resource-lifecycle-conformance.ts";
import "./store-lifecycle-conformance.ts";

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { parseJsonWith } from "../../src/parsing.ts";
import {
  computeSpecLock,
  hashTypeScriptTokens,
  SPEC_SOURCES,
  specLockSchema,
} from "./spec-lock.ts";

const repoRoot = resolve(import.meta.dirname, "../..");

describe("TLA+ source lock", () => {
  it("locks all non-trivia AST tokens for each modeled protocol", () => {
    const raw = readFileSync(resolve(repoRoot, "specs/spec-lock.json"), "utf8");
    const result = parseJsonWith(raw, specLockSchema);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(
      computeSpecLock(repoRoot),
      "Review the spec and trace tests, then run pnpm spec:lock.",
    ).toEqual(result.value);
  });

  it("detects changed real source tokens and ignores comments and whitespace", () => {
    const realSource = readFileSync(
      resolve(repoRoot, SPEC_SOURCES.ResourceLifecycle[0]),
      "utf8",
    );
    const hash = hashTypeScriptTokens(realSource);
    expect(hashTypeScriptTokens(`// detached comment\n\n${realSource}\n`)).toBe(
      hash,
    );
    expect(hashTypeScriptTokens(`${realSource}\nvoid 1;\n`)).not.toBe(hash);

    // The same scanner must preserve context-sensitive tokens in regexes and templates.
    const trickySource =
      'export function f(x: Record<string, Array<string>>) { return /https?:\\/\\//.test(`x${x["y"]}`); }';
    const withTrivia = trickySource
      .replace(">>)", "> >)")
      .replace("return", "return /* trivia */");
    expect(hashTypeScriptTokens(withTrivia)).toBe(
      hashTypeScriptTokens(trickySource),
    );
  });
});
