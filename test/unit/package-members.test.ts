import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";
import { z } from "zod";

import { type JsonValue, metadataSchema } from "../../src/contracts.ts";
import {
  beadSchemaSchema,
  type MemberId,
  memberIdSchema,
  typeOfMember,
} from "../../src/contracts/model.ts";
import { compareCodeUnits } from "../../src/domain/compare.ts";
import { isJsonObject, toJson } from "../../src/domain/json.ts";
import { MODEL } from "../../src/domain/packages/authorities.ts";
import { normalForm, typeKey } from "../../src/domain/packages/schemas.ts";
import { install, VERSIONED_OFFER } from "../../src/engine/installation.ts";
import { BUILT_IN_PACKAGES } from "../../src/packages/index.ts";
import { parseJsonWith } from "../../src/parsing.ts";
import { requireDefined } from "../../src/result.ts";

// Compares what this service installs for Annotation, Issue and Memory with
// what upstream's generator says an installation serves. Every rewrite below
// is one known difference, and anything else fails.

const descriptorSchema = z.object({
  id: z.object({ id: z.string() }),
  type: z.string(),
  authority: z.string(),
  body: metadataSchema,
  metadata: metadataSchema.optional(),
});
type Descriptor = z.infer<typeof descriptorSchema>;

const relationshipsSchema = z.record(
  z.string(),
  z.record(
    z.string(),
    z.object({
      abstract: z.boolean().optional(),
      refines: memberIdSchema,
      properties: z.array(metadataSchema),
      metadata: metadataSchema.default({}),
    }),
  ),
);

function readUpstream<T>(name: string, schema: z.ZodType<T>): T {
  const parsed = parseJsonWith(
    readFileSync(
      new URL(
        `../../conformance/upstream/combined/${name}.json`,
        import.meta.url,
      ),
      "utf8",
    ),
    schema,
  );
  if (!parsed.ok) throw new TypeError(`${name}: ${parsed.error}`);
  return parsed.value;
}

const { catalog } = install({
  offer: VERSIONED_OFFER,
  packages: BUILT_IN_PACKAGES,
});
const packages = BUILT_IN_PACKAGES.map(({ distribution }) => distribution);

const DEFINITIONS = "sys/definitions/";
const nameOf = ({ id, body }: Descriptor): string =>
  id.id.startsWith(DEFINITIONS) ?
    DEFINITIONS
  : z.string().catch(id.id).parse(body["memberName"]);

const oursOf = (authority: string): ReadonlyArray<Descriptor> =>
  catalog.descriptors
    .map((descriptor) => descriptorSchema.parse(toJson(descriptor)))
    .filter(({ body }) => body["packageAuthority"] === authority);

type Rewrite = (value: Record<string, JsonValue>) => JsonValue;
const rewriting =
  (rewrite: Rewrite) =>
  (value: JsonValue): JsonValue => {
    if (Array.isArray(value)) return value.map(rewriting(rewrite));
    if (!isJsonObject(value)) return value;
    return rewrite(
      Object.fromEntries(
        Object.entries(value).map(([key, item]) => [
          key,
          rewriting(rewrite)(item),
        ]),
      ),
    );
  };

// Upstream allocates member IDs from the operation paths of the Lumen source,
// and leaves out the revision each reference names. IDs are the service's to
// allocate, and every reference here is to one of this service's own.
const membersByName = (body: Record<string, JsonValue>): JsonValue => ({
  ...body,
  members: Object.keys(
    z.record(z.string(), z.unknown()).parse(body["members"]),
  ).toSorted(compareCodeUnits),
  imports: Object.keys(
    z.record(z.string(), z.unknown()).parse(body["imports"]),
  ).toSorted(compareCodeUnits),
});

// The YAML declares no pattern for Model's AbsoluteUri. Upstream's generator
// writes one all the same.
const URI_PATTERN = "^[A-Za-z][A-Za-z0-9+.-]*:";
const withoutUriPattern = rewriting(({ pattern, ...value }) =>
  pattern === undefined || pattern === URI_PATTERN ?
    value
  : { ...value, pattern },
);

// Upstream drops the bounds a property sets beside a named type.
const BOUNDS: Readonly<Record<string, Record<string, JsonValue>>> = {
  priority: { minimum: 0, maximum: 4 },
  estimatedMinutes: { minimum: 0 },
};
const withBounds = rewriting((property) => {
  const { name, type } = property;
  const bounds = typeof name === "string" ? BOUNDS[name] : undefined;
  if (
    bounds === undefined ||
    !isJsonObject(type) ||
    !isJsonObject(type["constraints"]) ||
    property["access"] !== undefined
  )
    return property;
  return {
    ...property,
    type: { ...type, constraints: { ...type["constraints"], ...bounds } },
  };
});

// Upstream describes parameters but not the members of a result.
// Which definition a member belongs to stands in its package authority.
const DEFINITION = "definition";
const withoutDefinition = rewriting((value) => {
  const { [DEFINITION]: definition, ...rest } = value;
  return isJsonObject(definition) && "id" in definition ? rest : value;
});
const withoutProse = rewriting(({ about: _about, ...value }) => value);

// Both carry a filter as JSON Schema: upstream whole, this service only its
// recursive conditions, inside a native array.
const FILTER = "#/$defs/core.Filter";
const CONDITION = "#/$defs/core.listCondition";
const withFilter = rewriting((value) => {
  const text = JSON.stringify(value);
  if (value["kind"] === "json-type" && text.includes(FILTER)) return "filter";
  return value["kind"] === "array" && text.includes(CONDITION) ?
      "filter"
    : value;
});

// Upstream writes a scalar or an open record in a stored body in place of the
// type that names it. Model keeps the name, which reads the same.
const BODY_SCHEMA = "bodySchema";
const withEffectiveNames = (body: Descriptor["body"]): Descriptor["body"] =>
  body[BODY_SCHEMA] === undefined ?
    body
  : {
      ...body,
      [BODY_SCHEMA]: requireDefined(
        toJson(
          normalForm(
            catalog.schemas,
            beadSchemaSchema.parse(body[BODY_SCHEMA]),
          ),
        ),
        "a schema is JSON",
      ),
    };

// Upstream elaborates the shorthand of a definition that this service keeps as
// it was published, so only what each one says it defines is compared.
const DOCUMENT_HEADER = /^---\npackage: .*\nversion: .*\nauthority: .*\n/u;
const headerOf = (document: JsonValue | undefined): string =>
  requireDefined(
    DOCUMENT_HEADER.exec(z.string().parse(document))?.[0],
    "a definition names its package",
  );

function comparable(descriptor: Descriptor): JsonValue {
  const { type, authority, metadata } = descriptor;
  const body = withEffectiveNames(descriptor.body);
  if (type === "Package")
    return toComparable({
      type,
      authority,
      body: membersByName({ ...body }),
      metadata,
    });
  if (type === "PackageDefinition")
    return toComparable({
      type,
      authority,
      body: { ...body, document: headerOf(body["document"]) },
      metadata,
    });
  const signature = body["signature"];
  if (signature === undefined || !isJsonObject(signature))
    return toComparable({ type, authority, body, metadata });
  const {
    // What a service supports is its own to report.
    idempotency: _idempotency,
    atomic: _atomic,
    ...declared
  } = body;
  const { success = null, failure = null, ...rest } = signature;
  return toComparable({
    type,
    authority,
    body: {
      ...declared,
      signature: {
        ...rest,
        success: withoutProse(success),
        failure: withoutProse(failure),
      },
    },
    metadata,
  });
}
const toComparable = (value: unknown): JsonValue =>
  withFilter(
    withoutDefinition(requireDefined(toJson(value), "a descriptor is JSON")),
  );

type Body = z.infer<typeof bodySchema>;
const bodySchema = z.looseObject({ properties: z.array(metadataSchema) });

// Upstream lists only the properties a type adds. This service installs the
// effective record that Model's type-refinement and type-presentation resolve:
// inherited properties first, each selector unless the subtype replaces it.
function effective(
  descriptor: Descriptor,
  types: ReadonlyMap<string, Descriptor>,
): Body {
  const own = bodySchema.parse(descriptor.body["bodySchema"]);
  const refines = z
    .object({ id: memberIdSchema })
    .optional()
    .parse(descriptor.body["refines"]);
  const parent =
    refines === undefined ? undefined : types.get(refines.id.memberName);
  if (parent === undefined) return own;
  const inherited = effective(parent, types);
  return {
    ...inherited,
    ...own,
    properties: [
      ...new Map(
        [...inherited.properties, ...own.properties].map(
          (property) => [property["name"], property] as const,
        ),
      ).values(),
    ],
  };
}

describe.each(packages)("the installed $package package", (distribution) => {
  const { package: name } = distribution;
  const authority = requireDefined(distribution.authority, name);
  const upstream = readUpstream(`${name}.members`, z.array(descriptorSchema));
  const ours = new Map(oursOf(authority).map((item) => [nameOf(item), item]));
  const types = new Map(
    upstream
      .filter(({ type }) => type === "BeadType")
      .map((item) => [nameOf(item), item]),
  );
  const named = upstream.map((item) => [nameOf(item), item] as const);

  it("installs exactly the members upstream lists", () => {
    expect([...ours.keys()].toSorted(compareCodeUnits)).toEqual(
      named.map(([member]) => member).toSorted(compareCodeUnits),
    );
  });

  it.each(named)("describes %s as upstream does", (member, theirs) => {
    const installed = requireDefined(ours.get(member), member);
    const { body } = theirs;
    const resolved =
      theirs.type === "BeadType" ?
        {
          ...theirs,
          body: { ...body, bodySchema: toComparable(effective(theirs, types)) },
        }
      : theirs;
    expect(comparable(installed)).toEqual(
      withBounds(withoutUriPattern(comparable(resolved))),
    );
  });
});

describe("the installed relationships", () => {
  const upstream = readUpstream("relationships", relationshipsSchema);
  const cases = packages.flatMap(({ package: name, authority }) =>
    Object.entries(upstream[name] ?? {}).map(
      ([member, declared]) =>
        [
          `${name}.${member}`,
          requireDefined(authority, name),
          member,
          declared,
        ] as const,
    ),
  );
  const installed = (id: MemberId) =>
    catalog.relationships.get(typeKey(typeOfMember(id)));

  it("are exactly those upstream lists", () => {
    const authorities = new Set(packages.map(({ authority }) => authority));
    expect(
      [...catalog.relationships.values()]
        .filter(({ type }) => authorities.has(type.authority))
        .map(({ type }) => typeKey(type))
        .toSorted(compareCodeUnits),
    ).toEqual(
      cases
        .map(([, authority, type]) => typeKey({ authority, type }))
        .toSorted(compareCodeUnits),
    );
  });

  it.each(cases)("install %s", (_name, authority, type, declared) => {
    const relationship = requireDefined(
      installed({ authority, memberName: type }),
      type,
    );
    const parent = installed(declared.refines);
    expect(relationship.abstract).toBe(declared.abstract ?? false);
    expect(relationship.families[1]).toEqual(
      declared.refines.authority === MODEL ?
        undefined
      : typeOfMember(declared.refines),
    );
    const inherited = parent?.policy ?? {
      unique: false,
      reflexive: false,
      acyclic: false,
    };
    const flags = z
      .object({
        "extern.bdp.unique": z.boolean().default(inherited.unique),
        "extern.bdp.reflexive": z.boolean().default(inherited.reflexive),
        "extern.bdp.acyclic": z.boolean().default(inherited.acyclic),
      })
      .parse(declared.metadata);
    expect(relationship.policy).toEqual({
      unique: flags["extern.bdp.unique"],
      reflexive: flags["extern.bdp.reflexive"],
      acyclic: flags["extern.bdp.acyclic"],
    });
    const effectiveOf = (properties: ReadonlyArray<unknown>) =>
      normalForm(
        catalog.schemas,
        beadSchemaSchema.parse(
          withoutProse(
            requireDefined(
              toJson({ kind: "record", open: false, properties }),
              "a record is JSON",
            ),
          ),
        ),
      );
    expect(effectiveOf(relationship.schema.properties)).toEqual(
      effectiveOf(
        declared.properties.length === 0 && parent !== undefined ?
          parent.schema.properties
        : declared.properties,
      ),
    );
  });
});
