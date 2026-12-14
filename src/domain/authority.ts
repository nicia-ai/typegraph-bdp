import mediaTypes from "mime-db/db.json" with { type: "json" };
import registrySnapshot from "mime-db/package.json" with { type: "json" };

import type {
  Filter,
  JsonPatch,
  JsonValue,
  ResourceRef,
  WritableResource,
} from "../contracts.ts";
import { isJsonArray, isJsonObject } from "./json.ts";

// The Core revision this provider implements, which its discovery document
// reports as `revision`.
export const SPEC_REVISION = "00080a9f404792bf73d5213c0998ff3213ab18b5";

// The authority that defines Core's own types: the generated core document,
// pinned to the revision implemented.
export const CORE_AUTHORITY = {
  scope: "uri",
  id: "https://github.com/gastownhall/bdp/blob/main/specs/generated/core.md",
  rev: SPEC_REVISION,
} as const satisfies ResourceRef;

// This provider installs no type packs. The pinned registry cache distinguishes
// IANA registrations from vendor guesses and keeps replay independent of network I/O.
const registered = new Set(
  Object.entries(mediaTypes)
    .filter(([, entry]) => "source" in entry && entry.source === "iana")
    .map(([type]) => type),
);
const registry = {
  scope: "uri",
  id: "https://www.iana.org/assignments/media-types",
  rev: registrySnapshot.version,
} as const;

export function resolveAuthority(resource: WritableResource): WritableResource {
  return (
      resource.authority === undefined &&
        registered.has(resource.type.toLowerCase())
    ) ?
      { ...resource, authority: registry }
    : resource;
}

// Core's own type paths. Core is installed in every scope and a bare type
// resolves through it first, so a write naming one of these without an
// authority, or with Core's, would mint a Core system resource.
const CORE_TYPES: ReadonlySet<string> = new Set([
  "rel",
  "beadtype",
  "beadtype/relationship-type",
  "operation",
  "channel",
  "alias",
  "capabilities",
  "content",
]);
export const RESERVED_TYPE = "The type is reserved for Core's own resources";

export const isCoreType = (type: string): boolean => CORE_TYPES.has(type);

// Whether a reference names Core's authority, at any revision.
const isCoreAuthority = (ref: ResourceRef): boolean =>
  ref.scope === CORE_AUTHORITY.scope && ref.id === CORE_AUTHORITY.id;

export function claimsCoreType(resource: WritableResource): boolean {
  return (
    isCoreType(resource.type) &&
    (resource.authority === undefined || isCoreAuthority(resource.authority))
  );
}

// An authority that names no scope is this scope's own. A scope serves every
// authority absolute, so this one stores and compares them anchored.
function anchorRef(ref: ResourceRef, scope: string): ResourceRef {
  return (ref.scope ?? null) === null ? { ...ref, scope } : ref;
}

function anchorValue(value: JsonValue, scope: string): JsonValue {
  if (!isJsonObject(value) || typeof value["id"] !== "string") return value;
  const named = value["scope"];
  return named === undefined || named === null ? { ...value, scope } : value;
}

export function anchorResource<R extends WritableResource>(
  resource: R,
  scope: string,
): R {
  return resource.authority === undefined ?
      resource
    : { ...resource, authority: anchorRef(resource.authority, scope) };
}

// A filter compares the served form, so a type reference or an `authority`
// value that names no scope is first resolved against this one.
export function anchorFilter(filter: Filter, scope: string): Filter {
  return filter.map((condition) => {
    if (condition.kind === "is-type") {
      const { authority } = condition.type;
      return authority === undefined ? condition : (
          {
            ...condition,
            type: { ...condition.type, authority: anchorRef(authority, scope) },
          }
        );
    }
    if (condition.kind !== "compare" || condition.field[0] !== "authority")
      return condition;
    const { value } = condition;
    if (condition.field.length === 1)
      return {
        ...condition,
        value:
          isJsonArray(value) ?
            value.map((item) => anchorValue(item, scope))
          : anchorValue(value, scope),
      };
    return condition.field[1] === "scope" && value === null ?
        { ...condition, value: scope }
      : condition;
  });
}

// A patch that writes an authority without a scope writes this scope's.
export function anchorPatch(patch: JsonPatch, scope: string): JsonPatch {
  return patch.map((operation) => {
    switch (operation.path) {
      case "/authority":
        return "value" in operation ?
            { ...operation, value: anchorValue(operation.value, scope) }
          : operation;
      case "/authority/scope":
        if (operation.op === "remove")
          return { op: "replace", path: operation.path, value: scope };
        return "value" in operation && operation.value === null ?
            { ...operation, value: scope }
          : operation;
      default:
        return operation;
    }
  });
}
