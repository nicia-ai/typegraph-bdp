import { resolve } from "node:path";

import { ESLint } from "eslint";
import { beforeAll, describe, expect, it } from "vitest";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
// Self-testing ESLint config: proves every custom AST, determinism, and
// architectural guardrail actually fires and was not silently dropped by a
// later flat-config block.
describe("ESLint architectural guardrails", () => {
  const eslint = new ESLint({ cwd: REPO_ROOT });

  async function lintSnippet(
    code: string,
    relativeFilePath: string,
  ): Promise<ReadonlyArray<string>> {
    const results = await eslint.lintText(code, {
      filePath: resolve(REPO_ROOT, relativeFilePath),
    });
    return results.flatMap((result) =>
      result.messages.map(
        (message) => `${message.ruleId ?? "unknown"}: ${message.message}`,
      ),
    );
  }

  // Charge the program build to setup rather than to whichever test runs first.
  beforeAll(async () => {
    await lintSnippet("export {};\n", "src/domain/compare.ts");
  });

  // Each snippet breaks exactly one guardrail in a pure domain module.
  it.each([
    [
      "TypeScript enums",
      "export enum Status { Open = 'open' }\n",
      "no-restricted-syntax",
    ],
    [
      "non-Error classes",
      "export class Service { run(): number { return 1; } }\n",
      "no-restricted-syntax",
    ],
    [
      "default exports",
      "export default function answer(): number { return 42; }\n",
      "no-restricted-syntax",
    ],
    [
      "raw JSON.parse outside src/parsing.ts",
      "export function bad(raw: string): unknown { return JSON.parse(raw); }\n",
      "parseJson",
    ],
    [
      "bare throw new Error(...) in src/",
      "export function fail(): never { throw new Error('boom'); }\n",
      "AppError",
    ],
    [
      "type assertions (as T)",
      "export function cast(x: unknown): string { return x as string; }\n",
      "@typescript-eslint/consistent-type-assertions",
    ],
    [
      "non-null assertions (!)",
      "export function unwrap(x: string | undefined): string { return x!; }\n",
      "@typescript-eslint/no-non-null-assertion",
    ],
    [
      "locale-dependent APIs in deterministic source files",
      "export function cmp(a: string, b: string): number { return a.localeCompare(b); }\n",
      "compareCodeUnits",
    ],
    [
      "node:* imports in src/domain/",
      'import { readFileSync } from "node:fs";\nexport function read(p: string): string { return readFileSync(p, "utf8"); }\n',
      "no-restricted-imports",
    ],
  ])("bans %s", async (_case, code, expected) => {
    const errors = await lintSnippet(code, "src/domain/compare.ts");
    expect(errors).toContainEqual(expect.stringContaining(expected));
  });
});
