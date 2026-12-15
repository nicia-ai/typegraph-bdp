import { expect } from "vitest";
import { z } from "zod";

import { type Resource, resourceSchema } from "../../src/contracts.ts";
import { parseJsonWith } from "../../src/parsing.ts";
import type { ConformanceScope } from "./conformance-harnesses.ts";
import { unmetRequirement } from "./conformance-model.ts";

// One case of the shared suite: it drives a scope over HTTP only.
export type Case = (scope: ConformanceScope) => Promise<void>;

const PROBLEM_MEDIA_TYPE = "application/problem+json";
// More pages than any scope here serves; reaching it means a cursor stopped advancing.
const MAX_PAGES = 50;

export const invalidParameter = {
  status: 400,
  code: "invalid-parameter",
} as const;

// The page envelope `enumerate` and `revisions` answer with: the items, and
// the cursor that continues the same read while more remain.
type PageShape<T extends z.ZodType> = {
  items: z.ZodArray<T>;
  cursor: z.ZodOptional<z.ZodString>;
};
export function pageOf<T extends z.ZodType>(
  item: T,
): z.ZodObject<PageShape<T>, z.core.$strict> {
  return z.strictObject({
    items: z.array(item),
    cursor: z.string().min(1).optional(),
  });
}
export const pageSchema = pageOf(resourceSchema);
const problemSchema = z.looseObject({
  type: z.string(),
  code: z.string(),
  status: z.int(),
});

export async function bodyOf<S extends z.ZodType>(
  response: Response,
  schema: S,
): Promise<z.output<S>> {
  const parsed = parseJsonWith(await response.text(), schema);
  if (!parsed.ok)
    throw new TypeError(
      `HTTP ${String(response.status)} body does not match: ${parsed.error}`,
    );
  return parsed.value;
}

export async function expectProblem(
  response: Response,
  expected: Readonly<{ status: number; code: string; detail?: string }>,
  context = "",
): Promise<void> {
  expect({ context, status: response.status }).toStrictEqual({
    context,
    status: expected.status,
  });
  expect(response.headers.get("content-type")).toBe(PROBLEM_MEDIA_TYPE);
  expect(await bodyOf(response, problemSchema)).toMatchObject({
    ...expected,
    type: `tag:bdp.dev,2026:problem/${expected.code}`,
  });
}

// Whether the scope's discovery advertises what a requirement names, as the
// registry's requirements read it.
export function advertises(
  scope: ConformanceScope,
  requirement: string,
): boolean {
  return unmetRequirement(scope.profile, [requirement]) === undefined;
}

export const isVersioned = (scope: ConformanceScope): boolean =>
  advertises(scope, "scope.revisionModel=versioned");

export const hasChangefeed = (scope: ConformanceScope): boolean =>
  advertises(scope, "core.changes");

export const json = (value: unknown): RequestInit => ({
  headers: { "content-type": "application/json" },
  body: JSON.stringify(value),
});

export const query = (name: string, value: unknown): string =>
  `${name}=${encodeURIComponent(JSON.stringify(value))}`;

export async function read(
  scope: ConformanceScope,
  path: string,
): Promise<z.output<typeof resourceSchema>> {
  const response = await scope.send(path);
  expect({ path, status: response.status }).toStrictEqual({
    path,
    status: 200,
  });
  return bodyOf(response, resourceSchema);
}

// Every resource an enumeration or a history holds: its first page, then each
// page the cursor continues at the same URL, until a page carries no cursor.
export async function drain(
  scope: ConformanceScope,
  path: string,
): Promise<ReadonlyArray<Resource>> {
  const items: Resource[] = [];
  const url = new URL(path, "https://drain.invalid/");
  for (let pages = 0; pages < MAX_PAGES; pages++) {
    const page = await bodyOf(
      await scope.send(`${url.pathname.slice(1)}${url.search}`),
      pageSchema,
    );
    items.push(...page.items);
    if (page.cursor === undefined) return items;
    url.searchParams.set("after", page.cursor);
  }
  throw new TypeError(
    `${path} did not finish within ${String(MAX_PAGES)} pages`,
  );
}

const JSONL_MEDIA_TYPE = "application/jsonl";

// The records of a JSON Lines body, each parsed by `schema`.
export async function linesOf<S extends z.ZodType>(
  response: Response,
  schema: S,
): Promise<ReadonlyArray<z.output<S>>> {
  expect({
    status: response.status,
    type: response.headers.get("content-type"),
  }).toStrictEqual({ status: 200, type: JSONL_MEDIA_TYPE });
  const text = await response.text();
  return text
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => {
      const parsed = parseJsonWith(line, schema);
      if (!parsed.ok)
        throw new TypeError(
          `A JSON Lines record does not match: ${parsed.error}`,
        );
      return parsed.value;
    });
}

const changeOrdinal = z.looseObject({ ordinal: z.int().positive() });

// The change log's head ordinal, so a case observes only its own commits.
export async function feedHead(scope: ConformanceScope): Promise<number> {
  const events = await linesOf(await scope.send("-/changes"), changeOrdinal);
  return events.at(-1)?.ordinal ?? 0;
}
