// Converts the vendored package YAML into the JSON module the provider installs,
// so no YAML parser runs in the server. With --check it only compares.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { format } from "prettier";
import { parse } from "yaml";

const PACKAGES = ["model", "core", "stdlib"];
const target = fileURLToPath(
  new URL("../src/packages/set1.json", import.meta.url),
);

export async function renderPackages() {
  const packages = PACKAGES.map((name) =>
    parse(
      readFileSync(
        new URL(
          `../conformance/upstream/combined/${name}.yaml`,
          import.meta.url,
        ),
        "utf8",
      ),
      { uniqueKeys: true },
    ),
  );
  return format(JSON.stringify(packages), { parser: "json" });
}

export async function checkPackages() {
  assert.equal(
    readFileSync(target, "utf8"),
    await renderPackages(),
    "src/packages/set1.json is stale; run pnpm packages",
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url))
  writeFileSync(target, await renderPackages());
