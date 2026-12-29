import { describe, expect, it } from "vitest";

import { TRANSFER_LIFETIME_SECONDS } from "../../src/adapters/typegraph/import-segments.ts";
import { LIMITS, PROTOCOL_VERSION } from "../../src/contracts.ts";
import { problemSchema } from "../../src/contracts/calls.ts";
import { importProgressSchema } from "../../src/contracts/transfer.ts";
import { readBackup, readSegment } from "../../src/domain/backup.ts";
import { bodyOf, JSONL_TYPE, serve } from "./http-fixture.ts";
import { storageEngines, withStore } from "./storage-engines.ts";

const jsonl = (records: ReadonlyArray<object>): string =>
  records.map((record) => `${JSON.stringify(record)}\n`).join("");
const OPENING = {
  kind: "export-begin",
  scope: "https://source.test/",
  cursor: "c",
};
const note = (id: string) => ({ id: { id }, type: "segment-note", body: {} });

describe("the records one request may hold", () => {
  const records = Array.from({ length: LIMITS.importRecords + 1 }, (_, at) =>
    note(`r${at}`),
  );
  const file = jsonl([
    OPENING,
    ...records,
    { kind: "export-end", count: records.length },
  ]);
  const refusal = { ok: false, error: { code: "request-too-large" } };

  it("bounds a whole file and a segment, but not the file its segments make", () => {
    expect(readBackup(file, "whole")).toMatchObject(refusal);
    expect(readSegment(file, { position: 0, records: 0 })).toMatchObject(
      refusal,
    );
    const joined = readBackup(file, "in-segments");
    expect(joined.ok && joined.value.records.length).toBe(records.length);
  });
});

describe.each(storageEngines)("an upload to $name", ({ open }) => {
  // More than one request clears away.
  const ABANDONED = 60;

  it("expires with every other of its age, however many there are", async () => {
    let now = Date.parse("2027-01-01T00:00:00Z");
    await withStore(open({ clock: () => new Date(now) }), async (store) => {
      const post = (url: string, body: string, key?: string) =>
        serve({ store }).send(url, {
          method: "POST",
          headers: {
            "content-type": JSONL_TYPE,
            "bdp-version": PROTOCOL_VERSION,
            ...(key === undefined ? {} : { "bdp-import-key": key }),
          },
          body,
        });
      const next: string[] = [];
      for (let at = 0; at < ABANDONED; at++) {
        const begun = await post(
          "-/import?segmented=true",
          jsonl([OPENING, note(`n${at}`)]),
          `upload-${at}`,
        );
        expect(begun.status).toBe(202);
        next.push((await bodyOf(begun, importProgressSchema)).next);
      }
      now += TRANSFER_LIFETIME_SECONDS * 1000;
      const codes = new Set<string>();
      for (const url of next.toReversed()) {
        const late = await post(url, jsonl([{ kind: "export-end", count: 1 }]));
        codes.add(
          late.ok ? "imported" : (await bodyOf(late, problemSchema)).code,
        );
      }
      expect([...codes]).toStrictEqual(["cursor-expired"]);
    });
  });
});
