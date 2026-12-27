import mediaTypes from "mime-db/db.json" with { type: "json" };

import type { Fault } from "../../contracts.ts";
import type { TypeRef, TypeTest } from "../../contracts/model.ts";
import { err, ok, type Result } from "../../result.ts";
import { refuse } from "../fault.ts";
import { type Catalog } from "./catalog.ts";
import { isSubtype } from "./descriptors.ts";
import { type InstalledType, SYSTEM_PACKAGES } from "./descriptors.ts";
import { typeKey } from "./schemas.ts";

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
  | Readonly<{ kind: "registry" | "ad-hoc" | "missing"; type: TypeRef }>;

export type ResolvedDefinition = Exclude<Definition, { kind: "missing" }>;

const isMediaType = (type: string): boolean =>
  registered.has(type.toLowerCase());

export function definitionOf(catalog: Catalog, type: TypeRef): Definition {
  if (type.authority === undefined) return { kind: "ad-hoc", type };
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

// What a name alone stands for, against every installed type. An installed
// address comes first, then a bound prefix, then the registry, then whole
// trailing segments of declared names.
function resolveName(
  catalog: Catalog,
  name: string,
): Result<ResolvedDefinition, string> {
  const addressed = catalog.typesById.get(name);
  if (addressed !== undefined)
    return ok({ kind: "installed", type: addressed });
  if (name.startsWith(`${SYSTEM_PACKAGES}/`))
    return err(`${name} is not an installed type`);
  const [prefix = "", ...rest] = name.split("/");
  const bound = catalog.prefixes.get(prefix);
  if (bound !== undefined) {
    if (rest.length === 0)
      return err(`${prefix} names a package, not a type in it`);
    const id = bound.members[rest.join("/")]?.id;
    const type = id === undefined ? undefined : catalog.typesById.get(id);
    return type === undefined ?
        err(`${prefix} has no bead type ${rest.join("/")}`)
      : ok({ kind: "installed", type });
  }
  if (isMediaType(name))
    return ok({
      kind: "registry",
      type: { authority: MEDIA_TYPE_AUTHORITY, type: name },
    });
  const [only, second] = [...catalog.types.values()].filter(
    ({ type }) => type.type === name || type.type.endsWith(`/${name}`),
  );
  if (second !== undefined) return err(`The type name ${name} is ambiguous`);
  return ok(
    only === undefined ?
      { kind: "ad-hoc", type: { type: name } }
    : { kind: "installed", type: only },
  );
}

const isAdHocName = (name: string): boolean =>
  name.split("/").every((segment) => segment !== "");

// Resolves the type a write names. An omitted authority is looked up, a null
// one leaves the name ad hoc, and a supplied one never falls back.
export function resolveWrittenType(
  catalog: Catalog,
  named: Readonly<{ type: string; authority?: string | null | undefined }>,
): Result<ResolvedDefinition, Fault> {
  const { type: name, authority } = named;
  if (!isAdHocName(name))
    return refuse("validation-failed", "A type name has no empty segment");
  if (authority === null) return ok({ kind: "ad-hoc", type: { type: name } });
  if (authority !== undefined) {
    const definition = definitionOf(catalog, { authority, type: name });
    return definition.kind === "missing" ?
        refuse(
          "validation-failed",
          `${authority} defines no available type ${name}`,
        )
      : ok(definition);
  }
  const found = resolveName(catalog, name);
  return found.ok ? found : refuse("validation-failed", found.error);
}

// A type test, with its operand resolved once against one snapshot of the
// installed packages.
export type BoundTypeTest = Readonly<{ type: TypeRef }>;

export function resolveTypeTest(
  catalog: Catalog,
  { authority, type: name }: TypeTest,
): Result<BoundTypeTest, Fault> {
  if (authority !== undefined && authority !== null)
    return ok({ type: { authority, type: name } });
  const found =
    authority === null ?
      ok({ kind: "ad-hoc", type: { type: name } } as const)
    : resolveName(catalog, name);
  if (!found.ok) return err({ code: "invalid-parameter", detail: found.error });
  return isAdHocName(name) ?
      ok({ type: typeOf(found.value) })
    : err({
        code: "invalid-parameter",
        detail: "A type name has no empty segment",
      });
}

// Membership of a declared type follows declared ancestry alone. An ad hoc name
// has only its path, so the names below it are its descendants.
export function passesTypeTest(
  input: Readonly<{
    catalog: Catalog;
    type: TypeRef;
    test: BoundTypeTest;
    match: "exact" | "is-a";
  }>,
): boolean {
  const { catalog, type, test, match } = input;
  if (match === "exact" || typeKey(type) === typeKey(test.type))
    return typeKey(type) === typeKey(test.type);
  if (test.type.authority === undefined)
    return (
      type.authority === undefined && type.type.startsWith(`${test.type.type}/`)
    );
  return isSubtype({ types: catalog.types, type, ancestor: test.type });
}
