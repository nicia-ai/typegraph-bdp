import fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  resourceRefSchema,
  resourceSchema,
  writableResourceSchema,
} from "../../src/contracts.ts";
import { patchResource } from "../../src/domain/resource-patch.ts";
import { canonicalWritable } from "../../src/domain/resource-value.ts";
import { propertyRuns } from "./property-budget.ts";

describe("BDP reference equality", () => {
  it("keeps arbitrary JSON opaque when comparing both local scope spellings", () => {
    fc.assert(
      fc.property(fc.jsonValue(), fc.string({ minLength: 1 }), (opaque, id) => {
        const resource = {
          type: "ad-hoc",
          body: { data: opaque },
          metadata: { data: opaque },
          authority: { id, rev: "v1" },
        };
        const local = {
          ...resource,
          authority: { ...resource.authority, scope: null },
        };
        const a = writableResourceSchema.parse(resource);
        const b = writableResourceSchema.parse(local);
        expect(canonicalWritable(a)).toBe(canonicalWritable(b));
        const changed = writableResourceSchema.parse({
          ...local,
          body: { scope: null, data: opaque },
        });
        expect(canonicalWritable(changed)).not.toBe(canonicalWritable(a));
        const actual = resourceSchema.parse({
          ...local,
          id: { id: "item", rev: "one" },
        });
        expect(
          patchResource({
            resource: actual,
            patch: [{ op: "test", path: "/authority/scope", value: null }],
          }).ok,
        ).toBe(true);
      }),
      { numRuns: propertyRuns({ ci: 70, local: 100 }) },
    );
  });
  it("requires URI-scoped names to be absolute", () => {
    fc.assert(
      fc.property(fc.stringMatching(/^[a-z0-9]{1,20}$/), (name) => {
        expect(
          resourceRefSchema.safeParse({ scope: "uri", id: name }).success,
        ).toBe(false);
        expect(
          resourceRefSchema.safeParse({
            scope: "uri",
            id: "urn:example:" + name,
          }).success,
        ).toBe(true);
      }),
      { numRuns: propertyRuns({ ci: 60, local: 100 }) },
    );
  });
});
