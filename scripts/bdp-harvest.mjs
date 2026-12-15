// Harvests the located BDP Core obligations from the literate `core.lumen.md`:
// its id'd requirements, Appendix D, the §4 guarantees and two member clauses.
// Every obligation's lines locate it there. The `core.lumen` extract folds each
// requirement into a `/// normative:` line, and the harvest checks that the
// two agree, in order and in text.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

export const hash = (bytes, algorithm = "sha256") =>
  createHash(algorithm).update(bytes).digest("hex");

function sourceRow(id, lines, start) {
  const end = lines.findLastIndex((line) => line.trim() !== "") + 1;
  const kept = lines.slice(0, end);
  return {
    id,
    lines: [start + 1, start + kept.length],
    sha256: hash(kept.join("\n")),
  };
}

function headingSections(lines, pattern, prefix) {
  const items = lines.flatMap((line, index) => {
    const match = pattern.exec(line);
    return match === null ? [] : [{ id: prefix + match[1], start: index }];
  });
  return items.map(({ id, start }) => {
    const next = lines.findIndex(
      (line, index) => index > start && /^#{1,3} /.test(line),
    );
    const end = next === -1 ? lines.length : next;
    return sourceRow(id, lines.slice(start, end), start);
  });
}

// A block runs from its first line to the next blank line or bullet.
function blockEnd(lines, start) {
  let end = start + 1;
  while (
    end < lines.length &&
    lines[end].trim() !== "" &&
    !/^- \*\*/.test(lines[end])
  )
    end++;
  return end;
}

const fold = (text) => text.replaceAll("•", "").replace(/\s+/g, " ").trim();

// The text of each `/// normative:` line of the extract, continuations joined.
function normativeTexts(lines) {
  return lines.flatMap((line, index) => {
    const first = /^\s*\/\/\/ normative: (.*)$/.exec(line);
    if (first === null) return [];
    const parts = [first[1]];
    for (
      let next = index + 1;
      /^\s*\/\/\/\s{2,}\S/.test(lines[next] ?? "");
      next++
    )
      parts.push(lines[next].replace(/^\s*\/\/\/\s+/, ""));
    return [fold(parts.join(" "))];
  });
}

// Each `###### [id] Title` requirement runs to the next heading or fence.
function requirements(literate, extract) {
  const rows = literate.flatMap((line, start) => {
    const heading = /^###### \[([a-z0-9-]+)\] \S/.exec(line);
    if (heading === null) return [];
    let end = start + 1;
    while (
      end < literate.length &&
      !/^#{1,6} /.test(literate[end]) &&
      !literate[end].startsWith("```")
    )
      end++;
    const body = fold(literate.slice(start + 1, end).join(" "));
    return [
      {
        ...sourceRow(`req:${heading[1]}`, literate.slice(start, end), start),
        body,
      },
    ];
  });
  assert.equal(
    new Set(rows.map(({ id }) => id)).size,
    rows.length,
    "duplicate requirement id",
  );
  assert.deepEqual(
    rows.map(({ body }) => body),
    normativeTexts(extract),
    "requirements and the extract's normative lines disagree",
  );
  return rows.map(({ body, ...row }) => row);
}

// Two field clauses that bind `sort`; the literate source states them in the
// member lists beside the declarations.
function sortClauses(lines) {
  return [
    ["lumen:enumerate:sort-option", /^- `sort` — Server-side ordering /],
    ["lumen:EnumerateCaps:sort", /^- `sort` — Whether server-side `sort` /],
  ].map(([id, pattern]) => {
    const start = lines.findIndex((line) => pattern.test(line));
    assert.ok(start >= 0, `missing ${id}`);
    return sourceRow(id, lines.slice(start, blockEnd(lines, start)), start);
  });
}

function statusClauses(lines, section) {
  const [first, last] = section.lines;
  const rows = [];
  for (let index = first - 1; index < last; index++) {
    const status = /^- \*\*(20[012]|4\d{2}|4xx|5xx)\*\* /.exec(lines[index]);
    if (status !== null)
      rows.push(
        sourceRow(
          `http:D.8:${status[1]}`,
          lines.slice(index, blockEnd(lines, index)),
          index,
        ),
      );
    const tag = /^---id: (\S+)$/.exec(lines[index]);
    if (tag !== null) {
      assert.equal(lines[index - 1], "```lumen!", `${tag[1]} fence`);
      const body = lines.findIndex(
        (line, at) => at > index + 1 && line.trim() !== "",
      );
      rows.push({
        tag: true,
        ...sourceRow(
          `http:D.8:${tag[1]}`,
          lines.slice(index - 1, blockEnd(lines, body)),
          index - 1,
        ),
      });
    }
  }
  return [
    ...rows.filter((row) => row.tag !== true),
    ...rows.filter((row) => row.tag === true).map(({ tag, ...row }) => row),
  ];
}

function guarantees(lines) {
  const start = lines.indexOf(
    "## 4. Conformance — what a Core service MUST provide",
  );
  const end = lines.findIndex(
    (line, index) => index > start && line.startsWith("## "),
  );
  assert.ok(start > 0 && end > start, "missing Core conformance section");
  const items = [];
  for (let index = start; index < end; index++) {
    const item = /^(\d+)\. /.exec(lines[index]);
    if (item === null) continue;
    let last = index + 1;
    while (/^ {3,}\S/.test(lines[last] ?? "")) last++;
    items.push(
      sourceRow(`guarantee:E.${item[1]}`, lines.slice(index, last), index),
    );
  }
  assert.deepEqual(
    items.map(({ id }) => id),
    Array.from({ length: 14 }, (_, index) => `guarantee:E.${index + 1}`),
  );
  const discovery = lines.findIndex(
    (line, index) =>
      index > start && line.startsWith("Discovery advertises, per scope:"),
  );
  assert.ok(discovery > start && discovery < end, "missing discovery clause");
  return [
    ...items,
    sourceRow(
      "guarantee:E.discovery",
      lines.slice(discovery, blockEnd(lines, discovery)),
      discovery,
    ),
  ];
}

export function harvest({ declarations, prose }) {
  const extract = declarations.split("\n");
  const literate = prose.split("\n");
  assert.ok(
    literate.includes("## Appendix D. The HTTP/BDP binding"),
    "missing the HTTP binding appendix",
  );
  const http = headingSections(literate, /^### D\.(\d+) /, "http:D.");
  assert.deepEqual(
    http.map(({ id }) => id),
    Array.from({ length: 10 }, (_, index) => `http:D.${index + 1}`),
    "missing normative HTTP binding sections",
  );
  const statusSection = http.find(({ id }) => id === "http:D.8");
  assert.ok(statusSection, "missing HTTP status clauses");
  return [
    ...requirements(literate, extract),
    ...sortClauses(literate),
    ...http,
    ...statusClauses(literate, statusSection),
    ...guarantees(literate),
  ];
}

// The §3 route table: each primitive's method and route, discovery excluded.
export function routeTable(prose) {
  const rows = [
    ...prose.matchAll(/^\| (\w+) \| `([A-Z]+)` \| `(\/\S*)` \| .*\|$/gm),
  ];
  assert.ok(rows.length > 0, "missing the HTTP route table");
  return new Map(
    rows
      .filter(([, name]) => name !== "discovery")
      .map(([, name, method, path]) => [name, { method, path }]),
  );
}
