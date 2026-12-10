// Harvests the located BDP Core obligations from the two pinned sources: the
// literate `core.lumen.md`, whose prose carries Appendix D, the §4 guarantees
// and the member clauses, and the `core.lumen` extract of its declarations,
// whose `/// normative:` lines are the per-declaration requirements. An
// obligation's lines locate it in the extract when its ID starts `lumen:` and
// has a numbered suffix, and in the literate source otherwise.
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

function declarationRequirements(lines) {
  const sections = lines.flatMap((line, index) =>
    line.startsWith("## ") ? [{ name: line.slice(3), start: index }] : [],
  );
  return sections.flatMap(({ name, start }, index) => {
    const end = sections[index + 1]?.start ?? lines.length;
    const matches = lines
      .slice(start, end)
      .flatMap((line, offset) =>
        /^\s*\/\/\/ normative: /.test(line) ? [start + offset] : [],
      );
    return matches.map((first, annotation) => {
      let last = first + 1;
      while (/^\s*\/\/\/\s{2,}\S/.test(lines[last] ?? "")) last++;
      return sourceRow(
        `lumen:${name}:${annotation + 1}`,
        lines.slice(first, last),
        first,
      );
    });
  });
}

// Two field clauses that bind `sort`; the literate source states them in the
// member lists beside the declarations.
function sortClauses(lines) {
  return [
    ["lumen:list:sort-option", /^- `sort` — Server-side ordering /],
    ["lumen:ListCaps:sort", /^- `sort` — Whether server-side `sort` /],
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
  const http = headingSections(literate, /^### D\.([1-9]) /, "http:D.");
  assert.equal(http.length, 9, "missing normative HTTP binding sections");
  const statusSection = http.find(({ id }) => id === "http:D.8");
  assert.ok(statusSection, "missing HTTP status clauses");
  return [
    ...declarationRequirements(extract),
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
