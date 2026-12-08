import mediaTypes from "mime-db/db.json" with { type: "json" };
import registrySnapshot from "mime-db/package.json" with { type: "json" };

import type { WritableResource } from "../contracts.ts";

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
// authority would mint a Core system resource.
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

export function claimsCoreType(resource: WritableResource): boolean {
  return resource.authority === undefined && CORE_TYPES.has(resource.type);
}
