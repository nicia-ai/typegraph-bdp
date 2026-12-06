// Deterministic, host-independent lexicographic order over UTF-16 code units,
// which is JavaScript's own string order. It differs from code point and UTF-8
// byte order only for supplementary characters against U+E000..U+FFFF.
// Never depends on the machine's ICU / locale configuration.
export function compareCodeUnits(left: string, right: string): number {
  return (
    left < right ? -1
    : left > right ? 1
    : 0
  );
}
