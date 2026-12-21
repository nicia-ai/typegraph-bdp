import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";
import { z } from "zod";

import { metadataSchema } from "../../src/contracts.ts";
import {
  type Distribution,
  distributionSchema,
} from "../../src/domain/packages/distribution.ts";
import { instantiate } from "../../src/domain/packages/instances.ts";
import { createSchemaEmitter } from "../../src/domain/packages/json-schema.ts";
import {
  type Namespace,
  openNamespace,
} from "../../src/domain/packages/namespace.ts";
import packages from "../../src/packages/set1.json" with { type: "json" };
import { parseJsonWith } from "../../src/parsing.ts";
import { requireDefined } from "../../src/result.ts";

const bundleSchema = z.object({
  $defs: z.record(z.string(), metadataSchema),
});

function readBundle(): Readonly<Record<string, unknown>> {
  const parsed = parseJsonWith(
    readFileSync(
      new URL(
        "../../conformance/upstream/combined/set1.schema.json",
        import.meta.url,
      ),
      "utf8",
    ),
    bundleSchema,
  );
  if (!parsed.ok) throw new TypeError(parsed.error);
  return parsed.value.$defs;
}

// Upstream's generator tags these union members in the JSON Schema. The YAML,
// which is the machine contract, declares no tag for them.
const TAGGED_ONLY_IN_BUNDLE: Readonly<Record<string, string>> = {
  "core.Created": "created",
  "core.Updated": "updated",
  "core.Deleted": "deleted",
  "core.CallEnter": "call-enter",
  "core.CallLeave": "call-leave",
};

// The bundle constrains this name with a pattern its YAML omits.
const CONSTRAINED_ONLY_IN_BUNDLE = "model.AbsoluteUri";

function emitted(): Readonly<Record<string, unknown>> {
  const spaces = new Map<string, Namespace>();
  const emitter = createSchemaEmitter();
  const operationSchemas: Record<string, unknown> = {};
  for (const source of packages) {
    const distribution: Distribution = distributionSchema.parse(source);
    const space = openNamespace(distribution, spaces);
    spaces.set(space.authority, space);
    for (const member of space.members.values()) {
      const root = { space, module: member.module, bindings: new Map() };
      if (member.kind === "operation") {
        const { parameters = {}, success, limits } = member.declaration;
        const name = `${space.name}.${member.path}`;
        operationSchemas[`${name}.arguments`] = emitter.schemaOf({
          ...root,
          declaration: { properties: parameters },
        });
        for (const [part, declaration] of Object.entries({
          success,
          limits,
          responseItem:
            success?.type === "sequence" ? success.items : undefined,
          requestItem: Object.values(parameters).find(
            ({ type }) => type === "sequence",
          )?.items,
        }))
          if (declaration !== undefined)
            operationSchemas[`${name}.${part}`] = emitter.schemaOf({
              ...root,
              declaration,
            });
      } else if (member.declaration.typeParameters === undefined) {
        emitter.schemaOf({
          ...root,
          declaration: { type: member.path },
        });
        expect(instantiate(member).name).toBe(`${space.name}.${member.path}`);
      }
    }
  }
  return { ...emitter.definitions(), ...operationSchemas };
}

describe("the pinned package bundle", () => {
  const bundle = readBundle();
  const ours = emitted();

  it("names the definitions upstream names", () => {
    expect(Object.keys(ours).toSorted()).toEqual(
      Object.keys(bundle).toSorted(),
    );
  });

  const upstream = (name: string) =>
    z
      .object({
        properties: metadataSchema.optional(),
        required: z.array(z.string()).optional(),
      })
      .loose()
      .parse(requireDefined(bundle[name], name));
  const projectedAlike = Object.keys(bundle).filter(
    (name) =>
      name !== CONSTRAINED_ONLY_IN_BUNDLE &&
      TAGGED_ONLY_IN_BUNDLE[name] === undefined,
  );

  it.each(projectedAlike)("projects %s as upstream does", (name) => {
    expect(ours[name]).toEqual(upstream(name));
  });

  it(`projects ${CONSTRAINED_ONLY_IN_BUNDLE}, which only the bundle constrains`, () => {
    const { pattern, ...declared } = upstream(CONSTRAINED_ONLY_IN_BUNDLE);
    expect(pattern).toBe("^[A-Za-z][A-Za-z0-9+.-]*:");
    expect(ours[CONSTRAINED_ONLY_IN_BUNDLE]).toEqual(declared);
  });

  it.each(Object.entries(TAGGED_ONLY_IN_BUNDLE))(
    "projects %s, which only the bundle tags %s",
    (name, tag) => {
      const expected = upstream(name);
      const { kind, ...properties } = expected.properties ?? {};
      expect(kind).toEqual({ const: tag });
      expect(ours[name]).toEqual({
        ...expected,
        properties,
        required: expected.required?.filter((item) => item !== "kind"),
      });
    },
  );
});
