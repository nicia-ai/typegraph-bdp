import { afterAll, describe, expect, it } from "vitest";

import { compareCodeUnits } from "../../src/domain/compare.ts";
import { cases as suiteCases } from "./conformance-cases.ts";
import type { Case } from "./conformance-client.ts";
import { type Harness, harnesses } from "./conformance-harnesses.ts";
import {
  applicability,
  isSuiteEntry,
  readProfiles,
  readRegistry,
  suiteName,
} from "./conformance-model.ts";

const profiles = readProfiles();
const cases: Readonly<Record<string, Case>> = suiteCases;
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
    expect(Object.keys(cases).toSorted(compareCodeUnits)).toStrictEqual(
      suite.map(({ id }) => id).toSorted(compareCodeUnits),
    );
  });
});

for (const harness of harnesses) {
  const title = suiteName(profiles[harness.implementation]);
  describe(title, () => {
    afterAll(harness.shutdown);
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
