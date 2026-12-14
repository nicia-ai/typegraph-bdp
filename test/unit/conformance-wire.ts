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

// The page envelope every windowed read answers with. Only the live
// changefeed says whether a page reached its head, and only the first answer
// of `enumerate` or `revisions` names the channel holding every item.
type PageShape<T extends z.ZodType> = {
  items: z.ZodArray<T>;
  cursor: z.ZodOptional<z.ZodString>;
  channel: z.ZodOptional<z.ZodString>;
  head: z.ZodOptional<z.ZodBoolean>;
};
export function pageOf<T extends z.ZodType>(
  item: T,
): z.ZodObject<PageShape<T>, z.core.$strict> {
  return z.strictObject({
    items: z.array(item),
    cursor: z.string().min(1).optional(),
    channel: z.string().min(1).optional(),
    head: z.boolean().optional(),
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

// Only a versioned scope keeps a changefeed; an unversioned one may still
// offer `pull` for the channels its enumerations open.
export const hasChangefeed = (scope: ConformanceScope): boolean =>
  isVersioned(scope) && advertises(scope, "core.pull");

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

// Every resource an enumeration or a history holds: its first answer, then
// the channel it names pulled from its cursor, or from its first item when
// the answer carried none, until a window carries no cursor.
export async function drain(
  scope: ConformanceScope,
  path: string,
): Promise<ReadonlyArray<Resource>> {
  const first = await bodyOf(await scope.send(path), pageSchema);
  if (first.channel === undefined) {
    expect({ path, cursor: first.cursor }).toStrictEqual({
      path,
      cursor: undefined,
    });
    return first.items;
  }
  const items = [...first.items];
  let cursor = first.cursor;
  for (let pages = 0; pages < MAX_PAGES; pages++) {
    const after =
      cursor === undefined ? "" : `?after=${encodeURIComponent(cursor)}`;
    const page = await bodyOf(
      await scope.send(`${first.channel}/-/pull${after}`),
      pageSchema,
    );
    expect(page.channel).toBeUndefined();
    items.push(...page.items);
    if (page.cursor === undefined) return items;
    cursor = page.cursor;
  }
  throw new TypeError(
    `${path} did not finish within ${String(MAX_PAGES)} pages`,
  );
}

// The changefeed cursor at its head, so a case observes only its own commits.
export async function feedHead(scope: ConformanceScope): Promise<string> {
  const changes = pageOf(z.unknown()).required({ cursor: true, head: true });
  let page = await bodyOf(
    await scope.send("sys/changes/-/pull?from=0"),
    changes,
  );
  while (!page.head)
    page = await bodyOf(
      await scope.send(
        `sys/changes/-/pull?after=${encodeURIComponent(page.cursor)}`,
      ),
      changes,
    );
  return page.cursor;
}
