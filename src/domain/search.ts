import type { JsonValue, LiveResource } from "../contracts.ts";
import { isJsonArray, isJsonObject } from "./json.ts";
import { byId } from "./sort.ts";

// Lexical ranking over the text a body holds. A term matches wherever it
// stands, so a substring finds its resource, and rarer terms weigh more.

// The usual Okapi BM25 saturation and length constants.
const SATURATION = 1.2;
const LENGTH_WEIGHT = 0.75;
const SNIPPET_CONTEXT = 60;

export type Hit = Readonly<{
  resource: LiveResource;
  score: number;
  snippet: string;
}>;

function textOf(value: JsonValue): string {
  if (typeof value === "string") return value;
  if (isJsonArray(value)) return value.map(textOf).filter(Boolean).join("\n");
  return isJsonObject(value) ?
      Object.values(value).map(textOf).filter(Boolean).join("\n")
    : "";
}

const termsOf = (text: string): ReadonlyArray<string> => [
  ...new Set(text.toLowerCase().match(/[\p{L}\p{N}\p{M}]+/gu) ?? []),
];

function occurrences(text: string, term: string): number {
  let count = 0;
  for (
    let at = text.indexOf(term);
    at >= 0;
    at = text.indexOf(term, at + term.length)
  )
    count += 1;
  return count;
}

export function rank(
  resources: ReadonlyArray<LiveResource>,
  text: string,
): ReadonlyArray<Hit> {
  const terms = termsOf(text);
  const documents = resources.map((resource) => {
    const original = textOf(resource.body);
    const lowered = original.toLowerCase();
    return {
      resource,
      original,
      lowered,
      counts: terms.map((term) => occurrences(lowered, term)),
    };
  });
  const averageLength =
    documents.reduce((sum, { lowered }) => sum + lowered.length, 0) /
    Math.max(1, documents.length);
  const weights = terms.map((_, index) => {
    const holding = documents.filter(
      ({ counts }) => (counts[index] ?? 0) > 0,
    ).length;
    return Math.log(1 + (documents.length - holding + 0.5) / (holding + 0.5));
  });
  return documents
    .flatMap(({ resource, original, lowered, counts }) => {
      const length =
        1 -
        LENGTH_WEIGHT +
        (LENGTH_WEIGHT * lowered.length) / Math.max(1, averageLength);
      const score = counts.reduce(
        (sum, count, index) =>
          sum +
          ((weights[index] ?? 0) * count * (SATURATION + 1)) /
            (count + SATURATION * length),
        0,
      );
      return score > 0 ?
          [{ resource, score, snippet: snippetOf(original, lowered, terms) }]
        : [];
    })
    .toSorted((left, right) =>
      right.score === left.score ?
        byId(left.resource, right.resource)
      : right.score - left.score,
    );
}

// The text around the first match. Lowering can change a string's length, and
// then the whole start of the text stands in for an excerpt.
function snippetOf(
  original: string,
  lowered: string,
  terms: ReadonlyArray<string>,
): string {
  const first = Math.min(
    ...terms.map((term) => lowered.indexOf(term)).filter((at) => at >= 0),
  );
  const at = original.length === lowered.length ? first : 0;
  const from = Math.max(0, at - SNIPPET_CONTEXT);
  const excerpt = original
    .slice(from, at + SNIPPET_CONTEXT)
    .replaceAll(/\s+/gu, " ")
    .trim()
    .toWellFormed();
  return `${from > 0 ? "…" : ""}${excerpt}${
    at + SNIPPET_CONTEXT < original.length ? "…" : ""
  }`;
}
