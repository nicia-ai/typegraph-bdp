// Harvests the requirements of the pinned BDP sources. Upstream writes each one
// as a heading, `###### [id] Title`, that runs to the next heading. Headings
// inside a code fence are examples and state nothing.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

export const hash = (bytes, algorithm = "sha256") =>
  createHash(algorithm).update(bytes).digest("hex");

const HEADING = /^#{1,6} /;
const REQUIREMENT = /^#{3,6} \[([a-z0-9-]+)\] \S/;
const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

// The index of every heading outside a fence. A fence closes on a bare run of
// its own character at least as long as the one that opened it.
function headings(lines) {
  const found = [];
  let open;
  for (const [index, line] of lines.entries()) {
    const [, run, rest] = FENCE.exec(line) ?? [];
    if (open !== undefined) {
      if (run?.startsWith(open) && rest.trim() === "") open = undefined;
    } else if (run !== undefined) open = run;
    else if (HEADING.test(line)) found.push(index);
  }
  assert.equal(open, undefined, "unclosed code fence");
  return found;
}

function requirementsOf({ local, text }) {
  const lines = text.split("\n");
  const starts = headings(lines);
  return starts.flatMap((start, position) => {
    const heading = lines[start];
    const id = REQUIREMENT.exec(heading)?.[1];
    if (id === undefined) {
      assert.doesNotMatch(
        heading,
        /^#+ \[[^\]]*\](?!\()/,
        `${local}:${start + 1} is not a recognized requirement heading`,
      );
      return [];
    }
    const section = lines.slice(start, starts[position + 1]);
    const length = section.findLastIndex((line) => line.trim() !== "") + 1;
    return [
      {
        id,
        source: local,
        lines: [start + 1, start + length],
        sha256: hash(section.slice(0, length).join("\n")),
      },
    ];
  });
}

export function harvest(sources) {
  const rows = sources.flatMap(requirementsOf);
  assert.equal(
    new Set(rows.map(({ id }) => id)).size,
    rows.length,
    "duplicate requirement id",
  );
  return rows;
}
