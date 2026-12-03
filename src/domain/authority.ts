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
