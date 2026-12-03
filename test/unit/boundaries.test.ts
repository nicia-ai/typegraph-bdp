import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

import { describe, expect, it } from "vitest";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const SRC_DIR = resolve(REPO_ROOT, "src");
const ADAPTERS_DIR = resolve(SRC_DIR, "adapters");

function listTsFiles(dir: string): ReadonlyArray<string> {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listTsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      results.push(full);
    }
  }
  return results.toSorted();
}

function extractImportSpecifiers(source: string): ReadonlyArray<string> {
  const specifiers: string[] = [];
  const staticRe = /(?:import|export)\s+[^'"]*?from\s+["']([^"']+)["']/g;
  const dynamicRe = /import\(\s*["']([^"']+)["']\s*\)/g;
  const sideEffectRe = /^\s*import\s+["']([^"']+)["']/gm;
  for (const match of source.matchAll(staticRe)) {
    const spec = match[1];
    if (spec !== undefined) specifiers.push(spec);
  }
  for (const match of source.matchAll(sideEffectRe)) {
    const spec = match[1];
    if (spec !== undefined) specifiers.push(spec);
  }
  for (const match of source.matchAll(dynamicRe)) {
    const spec = match[1];
    if (spec !== undefined) specifiers.push(spec);
  }
  return specifiers;
}

describe("architectural boundaries", () => {
  const srcFiles = listTsFiles(SRC_DIR);
  const relFiles = srcFiles.map((file) => relative(REPO_ROOT, file));

  it("scans expected source files (sanity guard against vacuous passes)", () => {
    expect(relFiles).toContain("src/domain/resource-lifecycle.ts");
    expect(relFiles).toContain("src/adapters/typegraph.ts");
    expect(relFiles).toContain("src/parsing.ts");
  });

  it("keeps src/domain/ free of runtime, adapter, and process.env dependencies", () => {
    const domainFiles = srcFiles.filter((file) =>
      relative(REPO_ROOT, file).startsWith("src/domain/"),
    );
    expect(domainFiles.length).toBeGreaterThan(0);

    for (const file of domainFiles) {
      const source = readFileSync(file, "utf8");
      const specifiers = extractImportSpecifiers(source);
      for (const spec of specifiers) {
        expect(spec, `${file} imported node builtin`).not.toMatch(/^node:/);
        expect(spec, `${file} imported adapter`).not.toContain("/adapters/");
      }
      expect(source, `${file} referenced process.env`).not.toContain(
        "process.env",
      );
      expect(source, `${file} called fetch()`).not.toMatch(/\bfetch\s*\(/);
    }
  });

  // An adapter is a module under src/adapters/ together with its same-named folder.
  it("keeps each adapter from importing a sibling adapter", () => {
    const adapterOf = (file: string): string | undefined => {
      const path = relative(ADAPTERS_DIR, file);
      if (path.startsWith("..")) return undefined;
      return path.split("/")[0]?.replace(/\.ts$/u, "");
    };
    const adapters = new Set(srcFiles.map(adapterOf));
    expect(adapters).toEqual(
      new Set([undefined, "graph-scope", "nicia", "typegraph"]),
    );
    for (const file of srcFiles) {
      const own = adapterOf(file);
      if (own === undefined) continue;
      for (const spec of extractImportSpecifiers(readFileSync(file, "utf8"))) {
        if (!spec.startsWith(".")) continue;
        const target = adapterOf(resolve(dirname(file), spec));
        expect(
          target === undefined || target === own,
          `${relative(REPO_ROOT, file)} imported ${spec}`,
        ).toBe(true);
      }
    }
  });

  it("keeps TypeGraph storage engine imports inside their backend modules", () => {
    const backendModules = [
      "src/adapters/typegraph/pglite.ts",
      "src/adapters/typegraph/postgres.ts",
      "src/adapters/typegraph/sqlite.ts",
    ];
    const engineSpecifier =
      /^@nicia-ai\/typegraph\/(?:sqlite|postgres|adapters|backend)\b|better-sqlite3|drizzle-orm|@electric-sql\/pglite|^pg$/;
    const engineImports = srcFiles.flatMap((file) =>
      extractImportSpecifiers(readFileSync(file, "utf8"))
        .filter((spec) => engineSpecifier.test(spec))
        .map(() => relative(REPO_ROOT, file)),
    );
    expect(engineImports.length).toBeGreaterThan(0);
    expect(new Set(engineImports)).toEqual(new Set(backendModules));

    const graphImports = extractImportSpecifiers(
      readFileSync(resolve(SRC_DIR, "graph.ts"), "utf8"),
    );
    for (const spec of graphImports)
      expect(spec, "src/graph.ts imported an adapter").not.toContain(
        "adapters/",
      );
  });

  it("restricts JSON.parse exclusively to src/parsing.ts", () => {
    for (const file of srcFiles) {
      const rel = relative(REPO_ROOT, file);
      if (rel === "src/parsing.ts") continue;
      const source = readFileSync(file, "utf8");
      expect(source, `${rel} used raw JSON.parse`).not.toContain("JSON.parse");
    }
  });
});
