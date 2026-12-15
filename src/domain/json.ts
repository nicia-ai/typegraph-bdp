import type { JsonValue, Metadata } from "../contracts.ts";

export function isJsonArray(value: unknown): value is ReadonlyArray<JsonValue> {
  return Array.isArray(value);
}

export function isJsonObject(value: JsonValue): value is Metadata {
  return value !== null && typeof value === "object" && !isJsonArray(value);
}
