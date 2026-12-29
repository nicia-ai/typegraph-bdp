import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import ts from "typescript";
import { z } from "zod";

import { compareCodeUnits } from "../../src/domain/compare.ts";

const storeSources = [
  "src/adapters/typegraph.ts",
  "src/adapters/typegraph/calls.ts",
  "src/adapters/typegraph/log.ts",
  "src/adapters/typegraph/sqlite.ts",
  "src/adapters/typegraph/state.ts",
  "src/adapters/typegraph/transfer.ts",
  "src/contracts.ts",
  "src/domain/edits.ts",
  "src/domain/resource-id.ts",
  "src/domain/resource-lifecycle.ts",
  "src/engine/call.ts",
  "src/engine/core-delete.ts",
  "src/engine/core-writes.ts",
  "src/engine/guards.ts",
  "src/engine/presenting.ts",
  "src/engine/run-call.ts",
  "src/engine/workspace.ts",
  "src/graph.ts",
  "src/parsing.ts",
  "src/replay-log.ts",
  "src/store.ts",
] as const;

const pageSources = [
  "src/adapters/typegraph/cursor.ts",
  "src/domain/compare.ts",
  "src/domain/sort.ts",
  "src/engine/reads.ts",
] as const;

export const SPEC_SOURCES = {
  ResourceLifecycle: [...storeSources, ...pageSources],
  CommitRace: [...storeSources, ...pageSources],
  DataDirLock: [
    "src/adapters/typegraph/data-dir-lock.ts",
    "src/adapters/typegraph/pglite.ts",
    "src/parsing.ts",
  ],
  ImportTransfer: [
    ...storeSources,
    "src/adapters/typegraph/import-segments.ts",
    "src/domain/backup.ts",
    "src/domain/import-transfer.ts",
    "src/http/transfer.ts",
  ],
  Pagination: [
    ...storeSources,
    ...pageSources,
    "src/http/changes.ts",
    "src/http/collections.ts",
    "src/http/handler.ts",
    "src/http/list.ts",
    "src/http/page-position.ts",
    "src/http/pages.ts",
    "src/http/query.ts",
    "src/http/reads.ts",
    "src/http/responses.ts",
    "src/http/route.ts",
    "src/http/snapshots.ts",
    "src/http/transfer.ts",
  ],
  ReplyClaim: [
    "src/adapters/nicia.ts",
    "src/adapters/nicia/records.ts",
    "src/adapters/nicia/replies.ts",
    "src/adapters/nicia/sqlite-replies.ts",
    "src/engine/run-call.ts",
  ],
  StoreLifecycle: [
    "src/control-plane/store-shell.ts",
    "src/control-plane/store.ts",
    "src/domain/store-lifecycle.ts",
  ],
} as const satisfies Readonly<Record<string, ReadonlyArray<string>>>;

export const specLockSchema = z
  .strictObject({
    algorithm: z.literal("ts-tokens-sha256"),
    specs: z
      .record(
        z.string(),
        z
          .strictObject({
            files: z.record(z.string(), z.string().regex(/^[0-9a-f]{64}$/)),
          })
          .readonly(),
      )
      .readonly(),
  })
  .readonly();

export type SpecLock = z.infer<typeof specLockSchema>;

function collectNonTriviaTokens(
  node: ts.Node,
  sourceFile: ts.SourceFile,
  tokens: string[],
): void {
  if (node.kind === ts.SyntaxKind.EndOfFileToken || ts.isJSDoc(node)) {
    return;
  }
  const children = node.getChildren(sourceFile);
  if (children.length === 0) {
    if (node.kind !== ts.SyntaxKind.SyntaxList) {
      tokens.push(`${node.kind}:${node.getText(sourceFile)}`);
    }
    return;
  }
  for (const child of children) {
    collectNonTriviaTokens(child, sourceFile, tokens);
  }
}

// Parses the file with the TypeScript compiler API and hashes non-trivia AST
// leaf tokens. Unlike a standalone scanner, full parsing handles
// context-sensitive lexing (template literal tails, regexes, nested generics)
// while still ignoring comments (including JSDoc), blank lines, and formatting.
export function hashTypeScriptTokens(source: string): string {
  const sourceFile = ts.createSourceFile(
    "spec-lock-input.ts",
    source,
    ts.ScriptTarget.Latest,
    false,
    ts.ScriptKind.TS,
  );
  const tokens: string[] = [];
  collectNonTriviaTokens(sourceFile, sourceFile, tokens);
  const hash = createHash("sha256");
  for (const token of tokens) {
    hash.update(token);
    hash.update("\n");
  }
  return hash.digest("hex");
}

export function computeSpecLock(repoRoot: string): SpecLock {
  const specs: Record<string, Readonly<{ files: Record<string, string> }>> = {};
  const sortedEntries = Object.entries(SPEC_SOURCES).toSorted(
    ([left], [right]) => compareCodeUnits(left, right),
  );
  for (const [specName, filePaths] of sortedEntries) {
    const files: Record<string, string> = {};
    const sortedPaths = filePaths.toSorted((left, right) =>
      compareCodeUnits(left, right),
    );
    for (const relativePath of sortedPaths) {
      const source = readFileSync(resolve(repoRoot, relativePath), "utf8");
      files[relativePath] = hashTypeScriptTokens(source);
    }
    specs[specName] = { files };
  }
  return { algorithm: "ts-tokens-sha256", specs };
}
