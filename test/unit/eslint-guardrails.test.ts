import { resolve } from "node:path";

import { ESLint } from "eslint";
import { beforeAll, describe, expect, it } from "vitest";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
// Type-aware linting builds a TypeScript program before its first result.
const PROGRAM_BUILD_TIMEOUT_MS = 60_000;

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
  }, PROGRAM_BUILD_TIMEOUT_MS);

  it("bans TypeScript enums", async () => {
    const errors = await lintSnippet(
      "export enum Status { Open = 'open' }\n",
      "src/domain/compare.ts",
    );
    expect(errors.some((msg) => msg.includes("no-restricted-syntax"))).toBe(
      true,
    );
  });

  it("bans non-Error classes", async () => {
    const errors = await lintSnippet(
      "export class Service { run(): number { return 1; } }\n",
      "src/domain/compare.ts",
    );
    expect(errors.some((msg) => msg.includes("no-restricted-syntax"))).toBe(
      true,
    );
  });

  it("bans default exports", async () => {
    const errors = await lintSnippet(
      "export default function answer(): number { return 42; }\n",
      "src/domain/compare.ts",
    );
    expect(errors.some((msg) => msg.includes("no-restricted-syntax"))).toBe(
      true,
    );
  });

  it("bans raw JSON.parse outside src/parsing.ts", async () => {
    const errors = await lintSnippet(
      "export function bad(raw: string): unknown { return JSON.parse(raw); }\n",
      "src/domain/compare.ts",
    );
    expect(errors.some((msg) => msg.includes("parseJson"))).toBe(true);
  });

  it("bans bare throw new Error(...) in src/", async () => {
    const errors = await lintSnippet(
      "export function fail(): never { throw new Error('boom'); }\n",
      "src/domain/compare.ts",
    );
    expect(errors.some((msg) => msg.includes("AppError"))).toBe(true);
  });

  it("bans type assertions (as T) and non-null assertions (!)", async () => {
    const assertionErrors = await lintSnippet(
      "export function cast(x: unknown): string { return x as string; }\n",
      "src/domain/compare.ts",
    );
    expect(
      assertionErrors.some((msg) =>
        msg.includes("@typescript-eslint/consistent-type-assertions"),
      ),
    ).toBe(true);

    const nonNullErrors = await lintSnippet(
      "export function unwrap(x: string | undefined): string { return x!; }\n",
      "src/domain/compare.ts",
    );
    expect(
      nonNullErrors.some((msg) =>
        msg.includes("@typescript-eslint/no-non-null-assertion"),
      ),
    ).toBe(true);
  });

  it("bans locale-dependent APIs in deterministic source files", async () => {
    const errors = await lintSnippet(
      "export function cmp(a: string, b: string): number { return a.localeCompare(b); }\n",
      "src/domain/compare.ts",
    );
    expect(errors.some((msg) => msg.includes("compareCodePoints"))).toBe(true);
  });

  it("prevents src/domain/ from importing node:* or adapters", async () => {
    const errors = await lintSnippet(
      'import { readFileSync } from "node:fs";\nexport function read(p: string): string { return readFileSync(p, "utf8"); }\n',
      "src/domain/compare.ts",
    );
    expect(errors.some((msg) => msg.includes("no-restricted-imports"))).toBe(
      true,
    );
  });
});
