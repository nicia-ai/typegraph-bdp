import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";
import { z } from "zod";

import { type JsonValue, metadataSchema } from "../../src/contracts.ts";
import { canonicalJson, isJsonObject } from "../../src/domain/json.ts";
import {
  type BoundDistribution,
  boundDistributionSchema,
} from "../../src/domain/packages/distribution.ts";
import { instantiate } from "../../src/domain/packages/instances.ts";
import { createSchemaEmitter } from "../../src/domain/packages/json-schema.ts";
import {
  type Namespace,
  openNamespace,
} from "../../src/domain/packages/namespace.ts";
import annotation from "../../src/packages/annotation/distribution.json" with { type: "json" };
import issue from "../../src/packages/issue/distribution.json" with { type: "json" };
import memory from "../../src/packages/memory/distribution.json" with { type: "json" };
import set1 from "../../src/packages/set1.json" with { type: "json" };
import { parseJsonWith } from "../../src/parsing.ts";
import { requireDefined } from "../../src/result.ts";

const packages = [...set1, annotation, issue, memory];

const bundleSchema = z.object({
  $defs: z.record(z.string(), metadataSchema),
});

// Upstream names a representation by the read form of its body, and gives each
// package its own copy of the open one. Ours are named by the bead type.
const renamed = (text: string): string =>
  text
    .replaceAll(/\bcore\.rep__\w+\.__openBead\b/gu, "core.rep__model.Bead")
    .replaceAll(/\b\w+\.__openBead\b/gu, "model.Bead__read")
    .replaceAll(/\bcore\.rep__(\w+\.\w+?)__read\b/gu, "core.rep__$1");

function readBundle(): Readonly<Record<string, unknown>> {
  const text = readFileSync(
    new URL(
      "../../conformance/upstream/combined/set1.schema.json",
      import.meta.url,
    ),
    "utf8",
  );
  const parsed = parseJsonWith(renamed(text), bundleSchema);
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

// Upstream's generator also spells each concrete dependency's external name into
// its schema. The YAML leaves that spelling to the DependencyTypeName union.
const DEPENDENCY_TAG = "kind";

// The bundle lists what a BeadType computes and drops what any other type does.
const SERVED_ONLY = "model.BeadType";

// The bundle constrains this name with a pattern its YAML omits.
const CONSTRAINED_ONLY_IN_BUNDLE = "model.AbsoluteUri";

function emitted(): Readonly<Record<string, unknown>> {
  const spaces = new Map<string, Namespace>();
  const emitter = createSchemaEmitter();
  const operationSchemas: Record<string, unknown> = {};
  for (const source of packages) {
    const distribution: BoundDistribution =
      boundDistributionSchema.parse(source);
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
            success?.type === "sequence" ?
              (success.items ?? success.arguments?.[0])
            : undefined,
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

  // A package that does not import Core's `ref<T>` spells the same reference with
  // the built-in, which upstream still resolves to Core's.
  const inlineReference = createSchemaEmitter().schemaOf({
    space: openNamespace(
      boundDistributionSchema.parse(requireDefined(packages[0], "Model")),
      new Map(),
    ),
    module: [],
    bindings: new Map(),
    declaration: { type: "ref" },
  });
  const referencesAlike = (value: JsonValue): JsonValue => {
    if (Array.isArray(value)) return value.map(referencesAlike);
    if (!isJsonObject(value)) return value;
    if (
      canonicalJson(value) === canonicalJson(inlineReference) ||
      (typeof value["$ref"] === "string" &&
        value["$ref"].startsWith("#/$defs/core.ref__"))
    )
      return "a reference";
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, referencesAlike(item)]),
    );
  };

  const upstream = (name: string) =>
    z
      .object({
        properties: metadataSchema.optional(),
        required: z.array(z.string()).optional(),
      })
      .loose()
      .parse(requireDefined(bundle[name], name));
  const isDependency = (name: string): boolean =>
    name.startsWith("issue.") &&
    upstream(name).properties?.[DEPENDENCY_TAG] !== undefined;
  const projectedAlike = Object.keys(bundle).filter(
    (name) =>
      name !== CONSTRAINED_ONLY_IN_BUNDLE &&
      name !== SERVED_ONLY &&
      !isDependency(name) &&
      TAGGED_ONLY_IN_BUNDLE[name] === undefined,
  );

  it.each(projectedAlike)("projects %s as upstream does", (name) => {
    expect(referencesAlike(metadataSchema.parse(ours[name]))).toEqual(
      referencesAlike(metadataSchema.parse(upstream(name))),
    );
  });

  it(`projects ${SERVED_ONLY} without its computed supertypes`, () => {
    const { supertypes, ...properties } =
      upstream(SERVED_ONLY).properties ?? {};
    expect(supertypes).toBeDefined();
    expect(ours[SERVED_ONLY]).toEqual({
      ...upstream(SERVED_ONLY),
      properties,
      required: upstream(SERVED_ONLY).required?.filter(
        (item) => item !== "supertypes",
      ),
    });
  });

  it.each(Object.keys(bundle).filter(isDependency))(
    "projects %s, whose external name only the bundle spells",
    (name) => {
      const expected = upstream(name);
      const { [DEPENDENCY_TAG]: tag, ...properties } =
        expected.properties ?? {};
      expect(tag).toBeDefined();
      expect(ours[name]).toEqual({
        ...expected,
        properties,
        required: expected.required?.filter((item) => item !== DEPENDENCY_TAG),
      });
    },
  );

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
