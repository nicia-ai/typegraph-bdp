import type { ResourceRef } from "../contracts.ts";

// Where a resource of a scope is read, one encoded segment at a time. A bare
// hyphen would be the fence that separates a target from an intrinsic.
export function localUrl(base: string, id: string): string {
  const path = id
    .split("/")
    .map((segment) => (segment === "-" ? "%2D" : encodeURIComponent(segment)))
    .join("/");
  return new URL(path, base).href;
}

const isWebUrl = (text: string): boolean => {
  const url = URL.canParse(text) ? new URL(text) : undefined;
  return (
    url !== undefined &&
    (url.protocol === "https:" || url.protocol === "http:") &&
    url.username === "" &&
    url.password === ""
  );
};

// The address a reference is read at, or nothing when following it is unsafe.
export function referenceUrl(
  base: string,
  { scope, id, rev }: ResourceRef,
): string | undefined {
  if (scope === "uri") return isWebUrl(id) ? new URL(id).href : undefined;
  if (scope !== undefined && scope !== null && !isWebUrl(scope))
    return undefined;
  const mount = scope ?? base;
  const read = localUrl(mount.endsWith("/") ? mount : `${mount}/`, id);
  return rev === undefined ? read : (
      `${read}?revision=${encodeURIComponent(rev)}`
    );
}
