// Converts the vendored package YAML into the JSON modules the provider
// installs, so no YAML parser runs in the server. With --check it only compares.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { format } from "prettier";
import { parse } from "yaml";

const readPackage = (name) =>
  parse(
    readFileSync(
      new URL(`../conformance/upstream/combined/${name}.yaml`, import.meta.url),
      "utf8",
    ),
    { uniqueKeys: true },
  );

// Each module and what it holds: Set 1 together, then one package apiece.
const MODULES = [
  {
    path: "src/packages/set1.json",
    read: () => ["model", "core", "stdlib"].map(readPackage),
  },
  ...["annotation", "issue", "memory"].map((name) => ({
    path: `src/packages/${name}/distribution.json`,
    read: () => readPackage(name),
  })),
];

const fileOf = (path) => fileURLToPath(new URL(`../${path}`, import.meta.url));

const render = ({ read }) => format(JSON.stringify(read()), { parser: "json" });

export async function checkPackages() {
  for (const module of MODULES)
    assert.equal(
      readFileSync(fileOf(module.path), "utf8"),
      await render(module),
      `${module.path} is stale; run pnpm packages`,
    );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--check")) await checkPackages();
  else
    for (const module of MODULES)
      writeFileSync(fileOf(module.path), await render(module));
}
