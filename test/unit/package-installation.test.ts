import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  beadTypeBodySchema,
  operationBodySchema,
} from "../../src/contracts/model.ts";
import { isSubtype } from "../../src/domain/packages/catalog.ts";
import { typeKey } from "../../src/domain/packages/relationships.ts";
import {
  definitionOf,
  MEDIA_TYPE_AUTHORITY,
  passesTypeTest,
  resolveTypeTest,
  resolveWrittenType,
  typeOf,
} from "../../src/domain/packages/resolution.ts";
import { succeed } from "../../src/engine/implementation.ts";
import { ok, requireDefined } from "../../src/result.ts";
import {
  acmeAuthority,
  acmePackage,
  catalogOf,
  coreSignature,
  SET1_IMPORTS,
  TRACKER_DEFINITION,
  trackerPackage,
} from "./host-package.ts";
import { success } from "./storage-engines.ts";

const authority = acmeAuthority("1.0.0");
const acme = (type: string) => ({ authority, type });

const installs = (definition: Readonly<Record<string, unknown>>) => () =>
  catalogOf(acmePackage({ definition }));
const typed = (properties: object, rest: object = {}) =>
  installs({
    imports: SET1_IMPORTS,
    beadTypes: { Subject: { properties, ...rest } },
  });
const related = (members: object, rest: object = {}) =>
  installs({
    imports: SET1_IMPORTS,
    beadSchemas: {
      Family: {
        refines: "model.Relationship",
        properties: {
          source: {
            type: "core.ref",
            arguments: [{ type: "Node" }],
            access: "computed",
          },
          target: { type: "core.ref", arguments: [{ type: "Node" }] },
        },
        ...members,
      },
      ...rest,
    },
    beadTypes: { Node: { properties: {} }, Leaf: { refines: "Node" } },
  });

describe("installing a package", () => {
  it("reflects every member, its ancestry and its package as pinned descriptors", () => {
    const { descriptors } = catalogOf(trackerPackage());
    const ours = new Map(
      descriptors
        .filter(({ id }) => id.id.startsWith("sys/packages/acme"))
        .map((descriptor) => [descriptor.id.id, descriptor]),
    );
    expect([...ours.keys()].toSorted()).toStrictEqual([
      "sys/packages/acme",
      "sys/packages/acme/Item",
      "sys/packages/acme/Saga",
      "sys/packages/acme/Ticket",
      "sys/packages/acme/updateTask",
    ]);
    const task = beadTypeBodySchema.parse(
      ours.get("sys/packages/acme/Ticket")?.body,
    );
    expect(task.refines).toStrictEqual(acme("Item"));
    const update = operationBodySchema.parse(
      ours.get("sys/packages/acme/updateTask")?.body,
    );
    expect(update.memberName).toBe("updateTask");
    expect(task.supertypes.map(({ type }) => type)).toStrictEqual([
      "Item",
      "Bead",
    ]);
    expect(ours.get("sys/packages/acme")?.body).toMatchObject({
      name: "acme",
      members: { Ticket: { id: "sys/packages/acme/Ticket" } },
      imports: { model: { id: "sys/packages/model" } },
    });
  });

  it("gives one installation one digest, and any change another", () => {
    const { digest } = catalogOf(trackerPackage());
    expect(catalogOf(trackerPackage()).digest).toBe(digest);
    const { Saga } = TRACKER_DEFINITION.beadTypes;
    const changed = catalogOf(
      trackerPackage({
        definition: {
          beadTypes: {
            ...TRACKER_DEFINITION.beadTypes,
            Saga: { ...Saga, about: "A larger piece of work." },
          },
        },
      }),
    );
    expect(changed.digest).not.toBe(digest);
  });

  it("resolves names from a module outward and then through an import", () => {
    const catalog = catalogOf(
      acmePackage({
        definition: {
          imports: SET1_IMPORTS,
          beadTypes: { Note: { properties: { top: { type: "bool" } } } },
          modules: {
            review: {
              beadTypes: {
                Note: { properties: { inner: { type: "bool" } } },
                Finding: { refines: "Note", properties: {} },
              },
              modules: {
                deep: { beadTypes: { Nested: { refines: "Note" } } },
              },
            },
          },
        },
      }),
    );
    for (const name of ["review/Finding", "review/deep/Nested"])
      expect(catalog.types.get(typeKey(acme(name)))?.supertypes).toStrictEqual([
        acme("review/Note"),
      ]);
  });

  it.each([
    ["an undeclared type", typed({ x: { type: "Nowhere" } }), /not declared/u],
    [
      "an import at another version",
      installs({
        imports: { model: { ...SET1_IMPORTS.model, version: "9.9.9" } },
        beadTypes: { A: { properties: {} } },
      }),
      /needs .* at 9\.9\.9/u,
    ],
    ["an empty package", installs({}), /declares nothing/u],
    [
      "a member declared twice",
      installs({
        beadSchemas: { A: { type: "string" } },
        beadTypes: { A: { properties: {} } },
      }),
      /declared twice/u,
    ],
    [
      "a type that refines itself",
      installs({
        beadTypes: {
          A: { refines: "B", properties: {} },
          B: { refines: "A", properties: {} },
        },
      }),
      /refines itself/u,
    ],
    [
      "a facet of another scalar",
      typed({ x: { type: "string", minimum: 1 } }),
      /minimum does not apply/u,
    ],
    [
      "an inverted bound",
      typed({ x: { type: "number", minimum: 2, maximum: 1 } }),
      /inverted/u,
    ],
    [
      "a computed property nothing computes",
      typed({ x: { type: "string", access: "computed" } }),
      /nothing computes x/u,
    ],
    [
      "a bead that holds a sequence",
      typed({ x: { type: "sequence", items: { type: "string" } } }),
      /sequence/u,
    ],
    [
      "a bead type held by value",
      installs({
        beadTypes: {
          A: { properties: {} },
          B: { properties: { a: { type: "A" } } },
        },
      }),
      /hold a ref/u,
    ],
    [
      "a title that is not text",
      typed({ x: { type: "number" } }, { title: "x" }),
      /not a stored string/u,
    ],
    [
      "one property as title and body",
      typed({ x: { type: "string" } }, { title: "x", body: "x" }),
      /same property/u,
    ],
    [
      "a list of an unknown property",
      typed({ x: { type: "string" } }, { list: ["y"] }),
      /y is not a property/u,
    ],
    [
      "an operation nothing implements",
      installs({ operations: { run: {} } }),
      /nothing implements run/u,
    ],
    [
      "aliases that name each other",
      installs({
        beadSchemas: {
          A: { type: "B" },
          B: { anyOf: [{ type: "string" }, { type: "A" }] },
        },
        beadTypes: { C: { properties: { a: { type: "A" } } } },
      }),
      /names itself without containing anything/u,
    ],
    [
      "a set keyed on an optional member",
      typed({
        x: {
          type: "set",
          items: {
            properties: {
              key: { type: "string" },
              note: { type: "string", optional: true },
            },
          },
          on: ["note"],
        },
      }),
      /keyed on note, which is not a required property/u,
    ],
    [
      "a set keyed on a member its element lacks",
      typed({
        x: {
          type: "set",
          items: { properties: { key: { type: "string" } } },
          on: ["nowhere"],
        },
      }),
      /keyed on nowhere/u,
    ],
    [
      "a body that types its extra members",
      installs({
        beadTypes: {
          A: { properties: {}, additionalProperties: { type: "string" } },
        },
      }),
      /additional members of any type or none/u,
    ],
  ])("refuses %s", (_name, install, reason) => {
    expect(install).toThrow(reason);
  });

  it.each([
    ["drops a requirement", { type: "string", optional: true }, /required/u],
    ["admits another type", { type: "number" }, /admits values/u],
    ["widens a bound", { type: "string", minLength: 1 }, /admits values/u],
  ])("refuses a refinement that %s", (_name, name, reason) => {
    expect(
      installs({
        beadTypes: {
          Parent: { properties: { name: { type: "string", minLength: 2 } } },
          Child: { refines: "Parent", properties: { name } },
        },
      }),
    ).toThrow(reason);
  });

  it("accepts a refinement that narrows, and keeps its parent's other properties", () => {
    const catalog = catalogOf(
      acmePackage({
        definition: {
          beadTypes: {
            Parent: {
              properties: {
                name: { type: "string", minLength: 2 },
                kept: { type: "bool" },
              },
            },
            Child: {
              refines: "Parent",
              properties: { name: { const: "fixed" } },
            },
          },
        },
      }),
    );
    expect(
      catalog.types
        .get(typeKey(acme("Child")))
        ?.schema.properties.map(({ name, type }) => [name, type.kind]),
    ).toStrictEqual([
      ["name", "literal"],
      ["kept", "scalar"],
    ]);
  });

  it.each([
    [
      "a stored source",
      related({
        properties: {
          source: { type: "core.ref", arguments: [{ type: "Node" }] },
          target: { type: "core.ref", arguments: [{ type: "Node" }] },
        },
      }),
      /computed source/u,
    ],
    [
      "a cascading delete",
      related({ $metadata: { "extern.bdp.onDelete": "cascade" } }),
      /only restrict/u,
    ],
    [
      "a policy that is not Boolean",
      related({ $metadata: { "extern.bdp.unique": "yes" } }),
      /not Boolean/u,
    ],
    [
      "a child that weakens its family's policy",
      related(
        { $metadata: { "extern.bdp.acyclic": true } },
        {
          Child: {
            refines: "Family",
            $metadata: { "extern.bdp.acyclic": false },
          },
        },
      ),
      /weakens/u,
    ],
    [
      "a child that widens an endpoint",
      related(
        {
          properties: {
            source: {
              type: "core.ref",
              arguments: [{ type: "Leaf" }],
              access: "computed",
            },
            target: { type: "core.ref", arguments: [{ type: "Leaf" }] },
          },
        },
        {
          Child: {
            refines: "Family",
            properties: {
              target: { type: "core.ref", arguments: [{ type: "Node" }] },
            },
          },
        },
      ),
      /widens an endpoint/u,
    ],
  ])("refuses a relationship with %s", (_name, install, reason) => {
    expect(install).toThrow(reason);
  });

  it("refuses to register an operation without the write's whole signature", () => {
    const { parameters, ...rest } = coreSignature("update");
    expect(() =>
      catalogOf(
        trackerPackage({
          definition: {
            operations: {
              updateTask: {
                ...rest,
                parameters: {
                  ...z.record(z.string(), z.unknown()).parse(parameters),
                  extra: { type: "any" },
                },
              },
            },
          },
        }),
      ),
    ).toThrow(/registers no operation with Core's update signature/u);
  });

  it("offers a sequence only in the formats that can deliver one", () => {
    const formats = (declaration: object) => {
      const { operations } = catalogOf(
        acmePackage({
          definition: { operations: { run: declaration } },
          operations: {
            run: { prepare: () => ok(() => Promise.resolve(succeed(null))) },
          },
        }),
      );
      const { requestFormats, responseFormats } = requireDefined(
        operations.get("sys/packages/acme/run"),
        "The operation is missing",
      );
      return { requestFormats, responseFormats };
    };
    const items = { type: "sequence", items: { type: "string" } };
    expect(formats({ success: { type: "string" } })).toStrictEqual({
      requestFormats: ["json"],
      responseFormats: ["json", "markdown"],
    });
    expect(
      formats({ parameters: { lines: items }, success: items }),
    ).toStrictEqual({
      requestFormats: ["json", "jsonl"],
      responseFormats: ["json", "markdown", "jsonl", "sse"],
    });
    for (const [declaration, reason] of [
      [{ parameters: { a: items, b: items } }, /two sequences/u],
      [{ parameters: { a: { ...items, optional: true } } }, /optional/u],
      [{ success: { type: "array", items } }, /nests a sequence/u],
      [{ failure: items }, /fails with a sequence/u],
      [{ parameters: { scope: { type: "any" } } }, /scope parameter/u],
      [{ pure: true, safe: false }, /pure and unsafe/u],
    ] as const)
      expect(() => formats(declaration)).toThrow(reason);
  });
});

describe("resolving a type name", () => {
  const catalog = catalogOf(trackerPackage());
  const written = (type: string, named?: string | null): unknown => {
    const resolved = resolveWrittenType(catalog, {
      type,
      ...(named === undefined ? {} : { authority: named }),
    });
    return resolved.ok ?
        { kind: resolved.value.kind, ...typeOf(resolved.value) }
      : resolved.error.code;
  };
  const task = { kind: "installed", ...acme("Ticket") };

  it.each([
    ["a shorthand", "Ticket", undefined, task],
    ["a prefixed name", "acme/Ticket", undefined, task],
    ["an installed address", "/sys/packages/acme/Ticket", undefined, task],
    ["an authority", "Ticket", authority, task],
    ["a null authority", "Ticket", null, { kind: "informal", type: "Ticket" }],
    [
      "a free name",
      "my/note",
      undefined,
      { kind: "informal", type: "my/note" },
    ],
    [
      "a registered media type",
      "text/markdown",
      undefined,
      {
        kind: "registry",
        type: "text/markdown",
        authority: MEDIA_TYPE_AUTHORITY,
      },
    ],
    ["a missing member", "acme/Nothing", undefined, "validation-failed"],
    [
      "an uninstalled address",
      "sys/packages/x/Y",
      undefined,
      "validation-failed",
    ],
    ["another authority", "Ticket", "urn:other", "validation-failed"],
    ["an empty name", "", undefined, "validation-failed"],
  ] as const)("reads %s", (_name, type, named, expected) => {
    expect(written(type, named)).toStrictEqual(expected);
  });

  it("refuses a shorthand two installed types answer to", () => {
    const ambiguous = catalogOf(
      acmePackage({
        definition: {
          modules: {
            a: { beadTypes: { Same: { properties: {} } } },
            b: { beadTypes: { Same: { properties: {} } } },
          },
        },
      }),
    );
    expect(resolveWrittenType(ambiguous, { type: "Same" })).toMatchObject({
      ok: false,
      error: { code: "validation-failed" },
    });
    expect(resolveTypeTest(ambiguous, { type: "Same" })).toMatchObject({
      ok: false,
      error: { code: "invalid-parameter" },
    });
    expect(resolveWrittenType(ambiguous, { type: "a/Same" })).toMatchObject({
      ok: true,
    });
  });

  it("follows declared ancestry, never the shape of a name", () => {
    const passes = (
      type: Readonly<{ type: string; authority?: string }>,
      test: string,
      match: "exact" | "is-a" = "is-a",
    ) =>
      passesTypeTest({
        catalog,
        type,
        test: success(resolveTypeTest(catalog, { type: test })),
        match,
      });
    expect(passes(acme("Ticket"), "Item")).toBe(true);
    expect(passes(acme("Ticket"), "Item", "exact")).toBe(false);
    expect(passes(acme("Ticket"), "Ticket", "exact")).toBe(true);
    expect(passes(acme("Item"), "Ticket")).toBe(false);
    expect(passes({ type: "Ticket" }, "Item")).toBe(false);
    expect(passes({ type: "note/child" }, "note")).toBe(false);
    expect(passes({ type: "note" }, "note")).toBe(true);
    expect(
      isSubtype({
        types: catalog.types,
        type: acme("Ticket"),
        ancestor: { authority: SET1_IMPORTS.model.authority, type: "Bead" },
      }),
    ).toBe(true);
    expect(
      definitionOf(catalog, { authority: "urn:gone", type: "Ticket" }).kind,
    ).toBe("missing");
  });
});
