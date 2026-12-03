import { describe, expect, it } from "vitest";

import { compareCodePoints } from "../../src/domain/compare.ts";
import { type Harness, harnesses } from "./conformance-harnesses.ts";
import {
  applicability,
  isSuiteEntry,
  readProfiles,
  readRegistry,
  suiteName,
} from "./conformance-model.ts";
import { readCases } from "./conformance-read-cases.ts";
import type { Case } from "./conformance-wire.ts";
import { writeCases } from "./conformance-write-cases.ts";

// Opening a PGlite or PostgreSQL scope takes about a second before a case starts.
const CASE_TIMEOUT_MS = 30_000;
const profiles = readProfiles();
const cases: Readonly<Record<string, Case>> = { ...readCases, ...writeCases };
const suite = Object.entries(readRegistry()).flatMap(([id, entry]) =>
  isSuiteEntry(entry) ? [{ id, entry }] : [],
);

function runnableOn({ implementation }: Harness) {
  return suite.flatMap(({ id, entry }) => {
    const run = cases[id];
    const runs =
      applicability({ entry, implementation, profiles }).kind === "runs";
    return run !== undefined && runs ? [{ title: entry.case, run }] : [];
  });
}

describe("the BDP conformance suite", () => {
  it("implements exactly the cases the evidence registry names", () => {
    expect(Object.keys(cases).toSorted(compareCodePoints)).toStrictEqual(
      suite.map(({ id }) => id).toSorted(compareCodePoints),
    );
  });
});

for (const harness of harnesses) {
  const title = suiteName(profiles[harness.implementation]);
  describe(title, { timeout: CASE_TIMEOUT_MS }, () => {
    for (const { title: name, run } of runnableOn(harness)) {
      it(name, async () => {
        expect.hasAssertions();
        const { scope, close } = await harness.open();
        try {
          await run(scope);
        } finally {
          await close();
        }
      });
    }
  });
}
