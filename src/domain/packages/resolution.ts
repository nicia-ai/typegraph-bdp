import mediaTypes from "mime-db/db.json" with { type: "json" };

import type { Fault } from "../../contracts.ts";
import type { TypeRef } from "../../contracts/model.ts";
import { err, ok, type Result } from "../../result.ts";
import { type Catalog, isSubtype } from "./catalog.ts";
import { type InstalledType, SYSTEM_PACKAGES } from "./descriptors.ts";
import { typeKey } from "./relationships.ts";

// What a type name means in one scope, when writing and when testing.

// The pinned registry cache distinguishes IANA registrations from vendor
// guesses and keeps resolution independent of network I/O.
export const MEDIA_TYPE_AUTHORITY =
  "https://www.iana.org/assignments/media-types";
const registered = new Set(
  Object.entries(mediaTypes)
    .filter(([, entry]) => "source" in entry && entry.source === "iana")
    .map(([type]) => type),
);

// The definition behind a stored type pair. A `missing` one names an authority
// this scope has no package for.
export type Definition =
  | Readonly<{ kind: "installed"; type: InstalledType }>
  | Readonly<{ kind: "registry" | "informal" | "missing"; type: TypeRef }>;

export type ResolvedDefinition = Exclude<Definition, { kind: "missing" }>;

const isMediaType = (type: string): boolean =>
  registered.has(type.toLowerCase());

export function definitionOf(catalog: Catalog, type: TypeRef): Definition {
  if (type.authority === undefined) return { kind: "informal", type };
  const installed = catalog.types.get(typeKey(type));
  if (installed !== undefined) return { kind: "installed", type: installed };
  return {
    kind:
      type.authority === MEDIA_TYPE_AUTHORITY && isMediaType(type.type) ?
        "registry"
      : "missing",
    type,
  };
}

export const typeOf = (definition: Definition): TypeRef =>
  definition.kind === "installed" ? definition.type.type : definition.type;

const refuse = (detail: string): Result<never, Fault> =>
  err({ code: "validation-failed", detail });

// Resolves the type a write names. An omitted authority is looked up, a null
// one leaves the name informal, and a supplied one never falls back.
export function resolveWrittenType(
  catalog: Catalog,
  named: Readonly<{ type: string; authority?: string | null | undefined }>,
): Result<ResolvedDefinition, Fault> {
  const { type: name, authority } = named;
  if (name === "") return refuse("A type needs a name");
  if (authority === null) return ok({ kind: "informal", type: { type: name } });
  if (authority !== undefined) {
    const definition = definitionOf(catalog, { authority, type: name });
    return definition.kind === "missing" ?
        refuse(`${authority} defines no available type ${name}`)
      : ok(definition);
  }
  const addressed = addressedType(catalog, name);
  if (addressed !== undefined) return addressed;
  const [prefix = "", ...rest] = name.split("/");
  const bound = catalog.prefixes.get(prefix);
  if (bound !== undefined) {
    const id = bound.members[rest.join("/")]?.id;
    const type = id === undefined ? undefined : catalog.typesById.get(id);
    return type === undefined ?
        refuse(`${prefix} has no type ${rest.join("/")}`)
      : ok({ kind: "installed", type });
  }
  if (isMediaType(name))
    return ok({
      kind: "registry",
      type: { authority: MEDIA_TYPE_AUTHORITY, type: name },
    });
  const matches = shorthand(catalog, name);
  const [only, second] = matches;
  if (second !== undefined) return refuse(`The type name ${name} is ambiguous`);
  return ok(
    only === undefined ?
      { kind: "informal", type: { type: name } }
    : { kind: "installed", type: only },
  );
}

// An exact installed address names its member, whatever the name looks like.
function addressedType(
  catalog: Catalog,
  name: string,
): Result<ResolvedDefinition, Fault> | undefined {
  const id = name.replace(/^\//u, "");
  if (!id.startsWith(`${SYSTEM_PACKAGES}/`)) return undefined;
  const type = catalog.typesById.get(id);
  return type === undefined ?
      refuse(`${name} is not an installed type`)
    : ok({ kind: "installed", type });
}

// Whole trailing segments of a relative name, so `Foo` finds `review/Foo`.
function shorthand(
  catalog: Catalog,
  name: string,
): ReadonlyArray<InstalledType> {
  return [...catalog.types.values()].filter(
    ({ type }) => type.type === name || type.type.endsWith(`/${name}`),
  );
}

// A type test, with its name resolved once against one snapshot of the
// installed packages. A name nothing installed answers to can still be the
// exact name of an informal type.
export type TypeTest = Readonly<{ type: TypeRef; installed: boolean }>;

export function resolveTypeTest(
  catalog: Catalog,
  named: TypeRef,
): Result<TypeTest, Fault> {
  const { authority, type: name } = named;
  if (authority !== undefined)
    return ok({ type: named, installed: catalog.types.has(typeKey(named)) });
  const addressed = addressedType(catalog, name);
  if (addressed !== undefined)
    return addressed.ok ?
        ok({ type: typeOf(addressed.value), installed: true })
      : err({ code: "invalid-parameter", detail: addressed.error.detail });
  const [only, second] = shorthand(catalog, name);
  if (second !== undefined)
    return err({
      code: "invalid-parameter",
      detail: `The type name ${name} is ambiguous`,
    });
  return ok(
    only === undefined ?
      { type: named, installed: false }
    : { type: only.type, installed: true },
  );
}

// Membership follows declared ancestry alone. A path prefix proves nothing.
export function passesTypeTest(
  input: Readonly<{
    catalog: Catalog;
    type: TypeRef;
    test: TypeTest;
    match: "exact" | "is-a";
  }>,
): boolean {
  const { catalog, type, test, match } = input;
  return match === "exact" || !test.installed ?
      typeKey(type) === typeKey(test.type)
    : isSubtype({ types: catalog.types, type, ancestor: test.type });
}
