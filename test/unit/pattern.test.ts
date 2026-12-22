import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { compileGlob, compileRegex } from "../../src/domain/pattern.ts";
import { propertyRuns } from "./property-budget.ts";

function regex(pattern: string, text: string): boolean {
  const compiled = compileRegex(pattern);
  if (!compiled.ok) throw new TypeError(`${pattern}: ${compiled.error}`);
  return compiled.value(text);
}

function glob(pattern: string, text: string): boolean {
  const compiled = compileGlob(pattern);
  if (!compiled.ok) throw new TypeError(`${pattern}: ${compiled.error}`);
  return compiled.value(text);
}

// Patterns built from pieces whose meaning does not depend on their neighbors.
const piece = fc.constantFrom(
  "a",
  "b",
  ".",
  "[ab]",
  "[^a]",
  "\\d",
  "\\w",
  "\\b",
  "\\B",
  "\\p{L}",
  "\\u0061",
  "\\u{1F600}",
  "\\uD83D\\uDE00",
  "\\x62",
  "\\.",
  "^",
  "$",
);
const atom = fc.constantFrom("a", "b", ".", "[ab1]", "\\w", "(?:ab|b)", "(a|)");
const quantifier = fc.constantFrom(
  "",
  "*",
  "+",
  "?",
  "{2}",
  "{1,3}",
  "{0,}",
  "*?",
);
const patternText = fc
  .array(
    fc.oneof(
      piece,
      fc.tuple(atom, quantifier).map((parts) => parts.join("")),
      fc.constant("|"),
    ),
    { maxLength: 7 },
  )
  .map((parts) => parts.join(""));
const subject = fc
  .array(fc.constantFrom("a", "b", "1", " ", "\n", "😀", "."), { maxLength: 8 })
  .map((parts) => parts.join(""));

describe("linear-time patterns", () => {
  it("agrees with the native engine on generated patterns", () => {
    fc.assert(
      fc.property(patternText, subject, (pattern, text) => {
        expect(
          regex(pattern, text),
          `/${pattern}/ on ${JSON.stringify(text)}`,
        ).toBe(new RegExp(pattern, "u").test(text));
      }),
      { numRuns: propertyRuns({ ci: 2000, local: 500 }) },
    );
  });

  it("matches a pathological pattern without backtracking", () => {
    const started = performance.now();
    expect(regex("^(a+)+$", `${"a".repeat(5000)}!`)).toBe(false);
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it.each([
    ["(a)\\1", "Backreferences"],
    ["(?<n>a)\\k<n>", "Backreferences"],
    ["(?=a)", "Lookaround"],
    ["(?<!a)b", "Lookaround"],
    ["(", "not a regular expression"],
    ["(?:a{1000}){1000}", "too large"],
    ["a{100000}", "too large"],
  ])("refuses %s", (pattern, reason) => {
    const compiled = compileRegex(pattern);
    expect(compiled.ok ? "compiled" : compiled.error).toContain(reason);
  });

  it.each([
    ["*.md", "notes/plan.md", true],
    ["*.md", "plan.mdx", false],
    ["plan-?", "plan-1", true],
    ["plan-?", "plan-12", false],
    ["[a-c]x", "bx", true],
    ["[!a-c]x", "bx", false],
    ["[]]", "]", true],
    ["\\*", "*", true],
    ["\\*", "a", false],
    ["a.c", "abc", false],
    ["?", "😀", true],
    ["", "", true],
    ["", "a", false],
  ])("globs %s against %s", (pattern, text, expected) => {
    expect(glob(pattern, text)).toBe(expected);
  });

  it.each(["[a", "a\\", "[z-a]"])("refuses the glob %s", (pattern) => {
    expect(compileGlob(pattern).ok).toBe(false);
  });
});
