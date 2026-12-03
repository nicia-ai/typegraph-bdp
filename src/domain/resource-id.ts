export const RESERVED_IDENTITY = "The resource identity is reserved";

export function isReservedId(id: string): boolean {
  return (
    id === "sys" ||
    id.startsWith("sys/") ||
    id === "bdp" ||
    id.startsWith("bdp/")
  );
}
