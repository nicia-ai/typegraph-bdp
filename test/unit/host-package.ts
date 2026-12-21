import { z } from "zod";

import { isJsonObject, memberOf, withMember } from "../../src/domain/json.ts";
import { CORE, MODEL } from "../../src/domain/packages/authorities.ts";
import type { Catalog } from "../../src/domain/packages/catalog.ts";
import type { WriteAction } from "../../src/domain/packages/descriptors.ts";
import { distributionSchema } from "../../src/domain/packages/distribution.ts";
import type {
  HostPackage,
  Implementation,
} from "../../src/engine/implementation.ts";
import { install, VERSIONED_OFFER } from "../../src/engine/installation.ts";
import set1 from "../../src/packages/set1.json" with { type: "json" };
import { ok, requireDefined } from "../../src/result.ts";

// Packages a host might install beside Set 1. `definition` holds whatever
// members a test needs its package to declare.

export const acmeAuthority = (version: string): string =>
  `urn:acme:widgets:${version}`;

export function acmePackage(
  input: Readonly<{
    version?: string;
    definition: Readonly<Record<string, unknown>>;
    operations?: Readonly<Record<string, Implementation>>;
  }>,
): HostPackage {
  const { version = "1.0.0", definition, operations = {} } = input;
  return {
    distribution: distributionSchema.parse({
      package: "acme",
      version,
      authority: acmeAuthority(version),
      ...definition,
    }),
    operations,
  };
}

export const widgetPackage = (
  input: Readonly<{ version: string; about: string }>,
): HostPackage =>
  acmePackage({
    version: input.version,
    definition: {
      beadTypes: {
        Widget: {
          about: input.about,
          properties: { name: { type: "string" } },
        },
      },
    },
  });

const installedPackages = z.array(distributionSchema).parse(set1);

const importOf = (authority: string) => {
  const { version } = requireDefined(
    installedPackages.find((item) => item.authority === authority),
    `${authority} is not distributed`,
  );
  return { authority, version };
};
export const SET1_IMPORTS = { model: importOf(MODEL), core: importOf(CORE) };

// Core's own declaration of a write, spelled as a package importing Core under
// the name `core` would repeat it.
export function coreSignature(
  action: WriteAction,
): Readonly<Record<string, unknown>> {
  const core = requireDefined(
    installedPackages.find(({ authority }) => authority === CORE),
    "Core is not distributed",
  );
  const declared = core.operations?.[action];
  const names = new Set(Object.keys(core.beadSchemas ?? {}));
  const qualified = (value: unknown, key = ""): unknown =>
    key === "type" && typeof value === "string" && names.has(value) ?
      `core.${value}`
    : Array.isArray(value) ? value.map((item: unknown) => qualified(item))
    : typeof value === "object" && value !== null ?
      Object.fromEntries(
        Object.entries(value).map(([member, inner]: [string, unknown]) => [
          member,
          qualified(inner, member),
        ]),
      )
    : value;
  return z.record(z.string(), z.unknown()).parse(qualified(declared));
}

const refTo = (type: string) => ({
  type: "core.ref",
  arguments: [{ type }],
});
const endpoints = (source: string, target: string) => ({
  source: { ...refTo(source), access: "computed" },
  target: refTo(target),
});

// A task tracker: an abstract bead type with two refinements, a relationship
// family of two, one compact relationship, and Core's update replaced for one
// type by an operation that stamps what it closes.
export const TRACKER_DEFINITION = {
  imports: SET1_IMPORTS,
  beadSchemas: {
    Depends: {
      refines: "model.Relationship",
      properties: endpoints("Item", "Item"),
      $metadata: { "extern.bdp.acyclic": true },
    },
    Blocks: {
      refines: "Depends",
      properties: {
        ...endpoints("Ticket", "Item"),
        reason: { type: "string", optional: true },
      },
      $metadata: { "extern.bdp.unique": true },
    },
    Within: {
      refines: "model.Relationship",
      properties: endpoints("Ticket", "Saga"),
    },
  },
  beadTypes: {
    Item: {
      refines: "model.Bead",
      abstract: true,
      title: "title",
      body: "notes",
      properties: {
        title: { type: "string", minLength: 1 },
        notes: { type: "string", optional: true },
      },
    },
    Saga: { refines: "Item", properties: {} },
    Ticket: {
      refines: "Item",
      list: ["title", "state"],
      properties: {
        state: {
          anyOf: [{ const: "open" }, { const: "closed" }],
          default: "open",
        },
        closedAt: { type: "string", optional: true, access: "readonly" },
        depends: { type: "array", items: { type: "Depends" }, optional: true },
        blocks: { type: "array", items: { type: "Blocks" }, optional: true },
        epic: {
          ...refTo("any"),
          optional: true,
          $metadata: { "extern.bdp.relationship": "Within" },
        },
        seeAlso: { ...refTo("Saga"), optional: true },
      },
      $metadata: { "bdp.update": "updateTask" },
    },
  },
  operations: { updateTask: coreSignature("update") },
} as const;

export const CLOSED_AT = "2026-12-20T12:00:00.000Z";

// Completes an update that closes a task with the time it closed.
const updateTask: Implementation = {
  prepare: ({ arguments: args }) =>
    ok((context) => {
      const { body } = args;
      const closes =
        isJsonObject(body) &&
        body["kind"] === "merge" &&
        memberOf(body["value"], "state") === "closed";
      return context.proceed(
        closes ?
          {
            ...args,
            body: {
              kind: "merge",
              value: withMember(
                z.record(z.string(), z.json()).parse(body["value"]),
                "closedAt",
                CLOSED_AT,
              ),
            },
          }
        : args,
      );
    }),
};

export const trackerPackage = (
  overrides: Readonly<{
    definition?: Readonly<Record<string, unknown>>;
    operations?: Readonly<Record<string, Implementation>>;
  }> = {},
): HostPackage =>
  acmePackage({
    definition: { ...TRACKER_DEFINITION, ...overrides.definition },
    operations: { updateTask, ...overrides.operations },
  });

export const catalogOf = (...packages: ReadonlyArray<HostPackage>): Catalog =>
  install({ offer: VERSIONED_OFFER, packages }).catalog;
