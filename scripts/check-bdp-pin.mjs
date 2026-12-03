import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { z } from "zod";

import { parseJsonWith } from "../src/parsing.ts";
import {
  applicability,
  collectedName,
  implementations,
  isSuiteEntry,
  ledgerSchema,
  nonblank,
  outcomeOf,
  outcomeStatuses,
  pinSchema,
  profilesSchema,
  registrySchema,
  SUITE_FILE,
  suiteName,
} from "../test/unit/conformance-model.ts";

const hash = (bytes, algorithm = "sha256") =>
  createHash(algorithm).update(bytes).digest("hex");
const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const vitest = fileURLToPath(
  new URL("vitest.mjs", import.meta.resolve("vitest/package.json")),
);
const listedTests = z
  .array(
    z
      .object({
        name: nonblank,
        file: nonblank,
      })
      .readonly(),
  )
  .readonly();

function readJson(text, schema, label) {
  const result = parseJsonWith(text, schema);
  if (!result.ok)
    assert.fail(
      `${label} has invalid JSON or an invalid shape: ${result.error}`,
    );
  return result.value;
}

function collectSections(lines, pattern, prefix) {
  const items = lines.flatMap((line, index) => {
    const match = line.match(pattern);
    return match === null ? [] : [{ id: prefix + match[1], start: index }];
  });
  return items.map(({ id, start }, index) => {
    const end = items[index + 1]?.start ?? lines.length;
    const section = lines.slice(start, end);
    while (/^\/\/\s*$/.test(section.at(-1) ?? "")) section.pop();
    return sourceRow(id, section, start);
  });
}

function sourceRow(id, lines, start) {
  return {
    id,
    lines: [start + 1, start + lines.length],
    sha256: hash(lines.join("\n")),
  };
}

function harvest(source) {
  const lines = source.split("\n");
  const sections = lines.flatMap((line, index) =>
    line.startsWith("## ") ? [{ name: line.slice(3), start: index }] : [],
  );
  const annotations = sections.flatMap(({ name, start }, index) => {
    const end = sections[index + 1]?.start ?? lines.length;
    const matches = lines
      .slice(start, end)
      .flatMap((line, offset) =>
        /^\s*\/\/\/ normative: /.test(line) ? [start + offset] : [],
      );
    return matches.map((first, annotation) => {
      let end = first + 1;
      while (/^\s*\/\/\/\s{2,}\S/.test(lines[end] ?? "")) end++;
      return sourceRow(
        `lumen:${name}:${annotation + 1}`,
        lines.slice(first, end),
        first,
      );
    });
  });
  const httpStart = lines.indexOf("// Appendix D. The HTTP/BDP binding");
  const guaranteesStart = lines.indexOf(
    "// Appendix E. Conformance — what a Core service MUST provide",
  );
  assert.ok(
    httpStart > 0 && guaranteesStart > httpStart,
    "missing normative appendices",
  );
  const http = collectSections(
    lines.slice(0, guaranteesStart - 1),
    /^\/\/ --- D\.([1-9]) /,
    "http:D.",
  );
  const statusSection = http.find(({ id }) => id === "http:D.8");
  assert.ok(statusSection, "missing HTTP status clauses");
  const [statusStart, statusEnd] = statusSection.lines;
  const statuses = [];
  const taggedClauses = [];
  for (let index = statusStart; index < statusEnd; index++) {
    const line = lines[index];
    const status = /^\/\/ {3}(20[012]|4\d{2}|4xx|5xx) {2}/.exec(line);
    if (status !== null) {
      const annotated = /^\/\/\/ id: /.test(lines[index - 1]);
      statuses.push({ name: status[1], start: annotated ? index - 1 : index });
    }
    const clause = /^\/\/\/ id: (\S+)$/.exec(line);
    if (clause !== null) taggedClauses.push({ name: clause[1], start: index });
  }
  const statusRows = statuses.map(({ name, start }, index) =>
    sourceRow(
      `http:D.8:${name}`,
      lines.slice(start, statuses[index + 1]?.start ?? statusEnd),
      start,
    ),
  );
  const taggedRows = taggedClauses.map(({ name, start }, index) => {
    const taggedEnd = taggedClauses[index + 1]?.start ?? statusEnd;
    const nextStatus = statuses.find((status) => status.start > start);
    const end = Math.min(taggedEnd, nextStatus?.start ?? statusEnd);
    return sourceRow(`http:D.8:${name}`, lines.slice(start, end), start);
  });
  const sortClauses = [
    ["lumen:list:sort-option", /^\s+\/\/\/ description: Server-side ordering /],
    [
      "lumen:ListCaps:sort",
      /^\s+\/\/\/ description: Whether server-side `sort` /,
    ],
  ].map(([id, pattern]) => {
    const start = lines.findIndex((line) => pattern.test(line));
    assert.ok(start >= 0, `missing ${id}`);
    return sourceRow(id, lines.slice(start, start + 2), start);
  });
  const guaranteesEnd = lines.indexOf(
    "// Discovery advertises, per scope: the primitives offered; whether history / patch /",
    guaranteesStart,
  );
  const guarantees = collectSections(
    lines.slice(0, guaranteesEnd),
    /^\/\/\s{1,2}(\d+)\. /,
    "guarantee:E.",
  ).filter((entry) => entry.lines[0] > guaranteesStart);
  assert.deepEqual(
    guarantees.map(({ id }) => id),
    Array.from({ length: 14 }, (_, index) => `guarantee:E.${index + 1}`),
  );
  assert.equal(http.length, 9, "missing normative HTTP binding sections");
  const guaranteesTail = lines.findIndex(
    (line, index) => index > guaranteesEnd && line.startsWith("// ==="),
  );
  assert.ok(guaranteesTail > guaranteesEnd, "missing discovery guarantees");
  return [
    ...annotations,
    ...sortClauses,
    ...http,
    ...statusRows,
    ...taggedRows,
    ...guarantees,
    sourceRow(
      "guarantee:E.discovery",
      lines.slice(guaranteesEnd, guaranteesTail),
      guaranteesEnd,
    ),
  ];
}

function checkProjections(source, openapi, schema) {
  const formalOps = [
    ...source.matchAll(/^\/\/\/ openapi = \{ operationId = "([^"]+)"(.*)$/gm),
  ];
  assert.ok(formalOps.length > 0, "missing formal OpenAPI annotations");
  const formalRoutes = new Map(
    [...source.matchAll(/^\/\/   (\w+) +([A-Z]+) +(\/\S*) +\S/gm)].map(
      ([, id, method, path]) => [id, { method, path }],
    ),
  );
  const projectedOps = Object.entries(openapi.paths).flatMap(
    ([path, members]) =>
      Object.entries(members).flatMap(([method, op]) =>
        typeof op.operationId === "string" ?
          [
            [
              op.operationId,
              { method: method.toUpperCase(), path, responses: op.responses },
            ],
          ]
        : [],
      ),
  );
  assert.equal(
    new Set(projectedOps.map(([id]) => id)).size,
    projectedOps.length,
    "duplicate operation IDs",
  );
  assert.deepEqual(
    projectedOps.map(([id]) => id).sort(),
    formalOps.map(([, id]) => id).sort(),
  );
  const projectedById = new Map(projectedOps);
  for (const [, id, annotation] of formalOps) {
    const { method, path, responses } = projectedById.get(id);
    assert.deepEqual(
      { method, path },
      formalRoutes.get(id),
      `${id} route projection`,
    );
    const statuses = [
      ...annotation.matchAll(/\bstatus = (?:\[([^\]]*)\]|(\d{3}))/g),
    ].flatMap(([, array, scalar]) =>
      scalar === undefined ?
        array.split(",").map((status) => status.trim())
      : [scalar],
    );
    assert.deepEqual(
      Object.keys(responses).sort(),
      statuses.sort(),
      `${id} status projection`,
    );
    for (const [status, response] of Object.entries(responses)) {
      if (Number(status) < 400) continue;
      const reply = id === "call" && status === "409";
      const mediaType = reply ? "application/json" : "application/problem+json";
      const shape = reply ? "Reply" : "Problem";
      assert.equal(
        response.content?.[mediaType]?.schema?.$ref,
        `#/components/schemas/${shape}`,
        `${id}/${status} body projection`,
      );
    }
  }
  const codeDeclaration = /^type ProblemCode = (.+)$/m.exec(source);
  assert.ok(codeDeclaration, "missing formal ProblemCode");
  const codes = [...codeDeclaration[1].matchAll(/"([^"]+)"/g)].map(
    ([, code]) => code,
  );
  assert.deepEqual(openapi.components.schemas.ProblemCode.enum, codes);
  assert.deepEqual(schema.$defs.ProblemCode.enum, codes);

  const openUnions = [
    ...source.matchAll(/^\/\/\/ jsonschema = \{ open = true \}\ntype (\w+)/gm),
  ].map(([, name]) => name);
  assert.deepEqual(openUnions, ["IdentityBasis", "Outcome"]);
  for (const projection of [openapi.components.schemas, schema.$defs]) {
    const basis = projection.IdentityBasis.oneOf;
    const outcome = projection.Outcome.oneOf;
    assert.deepEqual(basis.at(-1), {
      type: "string",
      not: { enum: basis.slice(0, -1).map((arm) => arm.const) },
    });
    assert.deepEqual(outcome.at(-1), {
      type: "object",
      required: ["kind"],
      properties: {
        kind: {
          type: "string",
          not: { enum: ["success", "failure", "fault", "canceled"] },
        },
      },
    });
    assert.deepEqual(projection.SortKey.properties.direction.enum, [
      "asc",
      "desc",
    ]);
    assert.deepEqual(projection.SortKey.required, ["field"]);
  }
  assert.ok(
    openapi.paths["/-/list"].get.parameters.some(
      (parameter) =>
        parameter.name === "sort" &&
        parameter.in === "query" &&
        parameter.required === false,
    ),
    "missing optional list sort query projection",
  );
  return projectedOps.length;
}

function checkLedger(ledger, registry, profiles) {
  const used = new Set();
  const counts = Object.fromEntries(
    implementations.map((name) => [
      name,
      Object.fromEntries(outcomeStatuses.map((status) => [status, 0])),
    ]),
  );
  for (const obligation of ledger.obligations) {
    const evidence = "evidence" in obligation ? obligation.evidence : [];
    assert.equal(
      new Set(evidence).size,
      evidence.length,
      `duplicate evidence for ${obligation.id}`,
    );
    for (const id of evidence) {
      assert.ok(
        Object.hasOwn(registry, id),
        `unknown evidence ${id} for ${obligation.id}`,
      );
      used.add(id);
    }
    const outcomes = implementations.map((implementation) => {
      try {
        return outcomeOf({ obligation, implementation, registry, profiles });
      } catch (error) {
        return assert.fail(error instanceof Error ? error.message : error);
      }
    });
    for (const [index, outcome] of outcomes.entries())
      counts[implementations[index]][outcome.status]++;
    assert.ok(
      evidence.length === 0 ||
        outcomes.some(
          ({ status }) => status === "covered" || status === "partial",
        ),
      `the evidence for ${obligation.id} runs on no implementation it binds`,
    );
  }
  assert.deepEqual(
    [...used].sort(),
    Object.keys(registry).sort(),
    "unused evidence registry entry",
  );
  return counts;
}

// Each registered check must be collected exactly once for every implementation
// it runs on, and the shared suite may hold no case the registry does not name.
function checkCollection(registry, profiles) {
  const skipped = implementations.filter((name) => {
    const { gate } = profiles[name];
    return gate !== undefined && process.env[gate] === undefined;
  });
  const expected = Object.entries(registry).flatMap(([id, entry]) => {
    const file = isSuiteEntry(entry) ? SUITE_FILE : entry.file;
    const runs = implementations.filter(
      (implementation) =>
        applicability({ entry, implementation, profiles }).kind === "runs",
    );
    assert.ok(runs.length > 0, `evidence ${id} runs on no implementation`);
    return runs
      .filter((implementation) => !skipped.includes(implementation))
      .map((implementation) => ({
        id,
        file,
        name: collectedName(entry, profiles[implementation]),
      }));
  });
  const files = [...new Set([SUITE_FILE, ...expected.map(({ file }) => file)])];
  const manifest = execFileSync(
    process.execPath,
    [vitest, "list", "--no-staticParse", ...files, "--json"],
    { cwd: repoRoot, encoding: "utf8" },
  );
  const tests = readJson(manifest, listedTests, "Vitest test listing").map(
    ({ name, file }) => ({ name, file: relative(repoRoot, file) }),
  );
  for (const { id, file, name } of expected) {
    const matches = tests.filter(
      (test) => test.name === name && test.file === file,
    );
    assert.equal(
      matches.length,
      1,
      `evidence ${id} must identify one collected Vitest test: ${name}`,
    );
  }
  const prefixes = implementations.map(
    (name) => `${suiteName(profiles[name])} > `,
  );
  const unregistered = tests.filter(
    ({ name, file }) =>
      file === SUITE_FILE &&
      prefixes.some((prefix) => name.startsWith(prefix)) &&
      !expected.some((entry) => entry.name === name),
  );
  assert.deepEqual(unregistered, [], "unregistered conformance case");
  return { collected: new Set(expected.map(({ name }) => name)).size, skipped };
}

const upstreamDir = fileURLToPath(
  new URL("../conformance/upstream", import.meta.url),
);

// Each flag replaces one input, so a test can check an altered copy of it.
const {
  values: {
    upstream: dirname,
    ledger: obligationsPath,
    evidence: evidencePath,
    profiles: profilesPath,
  },
} = parseArgs({
  options: {
    upstream: { type: "string", default: upstreamDir },
    ledger: {
      type: "string",
      default: join(repoRoot, "conformance/obligations.json"),
    },
    evidence: {
      type: "string",
      default: join(repoRoot, "conformance/evidence.json"),
    },
    profiles: {
      type: "string",
      default: join(repoRoot, "conformance/implementations.json"),
    },
  },
});
const pin = readJson(
  readFileSync(join(repoRoot, "conformance/bdp-pin.json"), "utf8"),
  pinSchema,
  "BDP source lock",
);
assert.equal(
  new Set(pin.files.map(({ local }) => local)).size,
  pin.files.length,
  "duplicate pinned artifact",
);
const assets = new Map();
for (const file of pin.files) {
  const bytes = readFileSync(join(dirname, file.local));
  assert.equal(
    hash(bytes),
    file.sha256,
    `${file.local} SHA-256 drift from ${pin.commit}`,
  );
  const blob = Buffer.concat([Buffer.from(`blob ${bytes.length}\0`), bytes]);
  assert.equal(
    hash(blob, "sha1"),
    file.gitBlob,
    `${file.local} Git blob drift`,
  );
  assets.set(file.local, bytes.toString("utf8"));
}
assert.match(
  assets.get("bdp.md"),
  new RegExp(`^version: "${pin.version.replaceAll(".", "\\.")}"$`, "m"),
);
assert.match(assets.get("bdp.md"), /^status: draft$/mu);
const openapi = readJson(
  assets.get("core.openapi.json"),
  z.looseObject({
    info: z.object({ version: z.string() }),
    paths: z.record(z.string(), z.record(z.string(), z.unknown())),
    components: z.object({ schemas: z.record(z.string(), z.unknown()) }),
  }),
  "the pinned OpenAPI artifact",
);
const schema = readJson(
  assets.get("core.schema.json"),
  z.looseObject({
    $defs: z.record(z.string(), z.unknown()),
  }),
  "the pinned JSON Schema artifact",
);
assert.equal(openapi.info.version, pin.version);
const source = assets.get("core.lumen");
const opportunities = harvest(source);
const ledger = readJson(
  readFileSync(obligationsPath, "utf8"),
  ledgerSchema,
  "BDP obligation ledger",
);
assert.equal(ledger.commit, pin.commit);
assert.equal(
  ledger.source,
  pin.files.find(({ authority }) => authority === "normative").path,
);
assert.deepEqual(
  ledger.obligations.map(({ id, lines, sha256 }) => ({ id, lines, sha256 })),
  opportunities,
  "review changed or unmapped BDP obligations",
);
const registry = readJson(
  readFileSync(evidencePath, "utf8"),
  registrySchema,
  "BDP evidence registry",
);
const profiles = readJson(
  readFileSync(profilesPath, "utf8"),
  profilesSchema,
  "BDP implementation profiles",
);
const counts = checkLedger(ledger, registry, profiles);
const collection = checkCollection(registry, profiles);
const operations = checkProjections(source, openapi, schema);
const outcomes = implementations.map((name) => {
  const count = counts[name];
  return `${profiles[name].name}: ${count.covered} covered, ${count.partial} partial, ${count.gap} gaps, ${count["not-applicable"]} not applicable`;
});
const skipped = collection.skipped.map(
  (name) =>
    `${profiles[name].name} checks not collected: ${profiles[name].gate} is unset\n`,
);
process.stdout.write(
  `BDP ${pin.version} ${pin.stage} ${pin.commit}: ${pin.files.length} artifacts, ${opportunities.length} obligations, ${operations} operation projections verified\n` +
    outcomes.map((line) => `${line}\n`).join("") +
    `${Object.keys(registry).length} registered checks, ${collection.collected} collected tests\n` +
    skipped.join(""),
);
