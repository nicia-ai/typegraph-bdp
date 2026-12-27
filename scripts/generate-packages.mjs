// Converts the vendored package YAML into the JSON modules the provider
// installs, so no YAML parser runs in the server. With --check it only compares.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { format } from "prettier";
import { parse } from "yaml";

const readUpstream = (path) =>
  readFileSync(
    new URL(`../conformance/upstream/${path}`, import.meta.url),
    "utf8",
  );

const readPackage = (name) =>
  parse(readUpstream(`combined/${name}.yaml`), { uniqueKeys: true });

const FRONT_MATTER = /^---\n([\s\S]*?)\n---\n/u;

function readMarkdown(path) {
  const text = readUpstream(path);
  const [matter = "", yaml = ""] = FRONT_MATTER.exec(text) ?? [];
  return { front: parse(yaml) ?? {}, prose: text.slice(matter.length).trim() };
}

// A file a package splits its prose into is vendored under its own name, or
// under the package's where two packages use the same one.
const vendored = (name, file) =>
  file === "operations.lumen.md" ? `${name}-${file}` : file;

// One complete Markdown document a package: its assembled declarations as front
// matter, then the prose of its root and of every file the root names.
function readDocument(name) {
  const root = readMarkdown(`${name}.lumen.md`);
  const parts = (root.front.files ?? []).map(
    (file) => readMarkdown(vendored(name, file)).prose,
  );
  const declarations = readUpstream(`combined/${name}.yaml`).trimEnd();
  return `---\n${declarations}\n---\n\n${[root.prose, ...parts].join("\n\n")}\n`;
}

const SET1 = ["model", "core", "stdlib"];
const COMMON = ["annotation", "issue", "memory"];

// Each module and what it holds: Set 1 together, one common package apiece, and
// the document of each by package name.
const MODULES = [
  {
    path: "src/packages/set1.json",
    read: () => SET1.map(readPackage),
  },
  ...COMMON.map((name) => ({
    path: `src/packages/${name}/distribution.json`,
    read: () => readPackage(name),
  })),
  {
    path: "src/packages/documents.json",
    read: () =>
      Object.fromEntries(
        [...SET1, ...COMMON].map((name) => [name, readDocument(name)]),
      ),
  },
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
  for (const module of MODULES)
    writeFileSync(fileOf(module.path), await render(module));
}
