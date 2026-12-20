export function isReservedId(id: string): boolean {
  return (
    id === "sys" ||
    id.startsWith("sys/") ||
    id === "bdp" ||
    id.startsWith("bdp/")
  );
}
