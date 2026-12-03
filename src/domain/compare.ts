// Deterministic, host-independent lexicographic string comparator.
// Never depends on the machine's ICU / locale configuration.
export function compareCodePoints(left: string, right: string): number {
  return (
    left < right ? -1
    : left > right ? 1
    : 0
  );
}
