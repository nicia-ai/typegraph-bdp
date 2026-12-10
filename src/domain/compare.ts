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

// Unicode code point order, which BDP prescribes for comparing JSON strings in
// filters. Equal prefixes span equal code units, so one index walks both.
export function compareCodePoints(left: string, right: string): number {
  let index = 0;
  while (index < left.length && index < right.length) {
    const leftPoint = left.codePointAt(index) ?? 0;
    const rightPoint = right.codePointAt(index) ?? 0;
    if (leftPoint !== rightPoint) return leftPoint < rightPoint ? -1 : 1;
    index += leftPoint > 0xffff ? 2 : 1;
  }
  return Math.sign(left.length - right.length);
}
