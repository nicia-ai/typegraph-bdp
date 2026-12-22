import { z } from "zod";

import type { Fault, LiveResource } from "../contracts.ts";
import { LIMITS } from "../contracts.ts";
import { memberOf } from "../domain/json.ts";
import { type Catalog, isSubtype } from "../domain/packages/catalog.ts";
import {
  definitionOf,
  resolveWrittenType,
  typeOf,
} from "../domain/packages/resolution.ts";
import { err, ok, type Result } from "../result.ts";
import type { BdpStore } from "../store.ts";
import { invalid, windowOf } from "./query.ts";

// The equalities that narrow a List: `type=Name` and `body.FIELD=scalar`.

const TYPE = "type";
const BODY = "body.";

export const predicatesSchema = z
  .array(z.tuple([z.string(), z.string()]).readonly())
  .readonly();
export type Predicates = z.infer<typeof predicatesSchema>;
type Test = (resource: LiveResource) => boolean;

const isPredicate = (name: string): boolean =>
  name === TYPE || name.startsWith(BODY);

// Separates the predicates from the controls a route reads for itself.
export function splitPredicates(
  url: URL,
): Readonly<{ predicates: Predicates; controls: URL }> {
  const controls = new URL(url);
  const predicates = [...url.searchParams].filter(([name]) =>
    isPredicate(name),
  );
  for (const [name] of predicates) controls.searchParams.delete(name);
  return { predicates, controls };
}

// Every predicate as one test, or why one of them cannot be applied.
export function compilePredicates(
  catalog: Catalog,
  predicates: Predicates,
): Result<Test, Fault> {
  const names = predicates.map(([name]) => name);
  if (new Set(names).size !== names.length)
    return invalid("A predicate is repeated");
  const tests: Test[] = [];
  for (const [name, value] of predicates) {
    const test =
      name === TYPE ?
        ofType(catalog, value)
      : ofField(name.slice(BODY.length), value);
    if (!test.ok) return test;
    tests.push(test.value);
  }
  return ok((resource) => tests.every((test) => test(resource)));
}

// Resources of the type or of one that refines it.
function ofType(catalog: Catalog, name: string): Result<Test, Fault> {
  const resolved = resolveWrittenType(catalog, { type: name });
  if (!resolved.ok)
    return err({ ...resolved.error, code: "invalid-parameter" });
  const wanted = typeOf(resolved.value);
  return ok(({ type, authority }) => {
    if (type === wanted.type && authority === wanted.authority) return true;
    const own = definitionOf(catalog, {
      type,
      ...(authority === undefined ? {} : { authority }),
    });
    return (
      own.kind === "installed" &&
      isSubtype({
        types: catalog.types,
        type: own.type.type,
        ancestor: wanted,
      })
    );
  });
}

// A scalar equals the text a URL can spell it as. A collection never does.
function ofField(field: string, value: string): Result<Test, Fault> {
  if (field === "") return invalid("A body predicate names one field");
  return ok(({ body }) => {
    const found = memberOf(body, field);
    return (
      found !== undefined &&
      (typeof found !== "object" || found === null) &&
      String(found) === value
    );
  });
}

export type Scan = Readonly<{
  items: ReadonlyArray<LiveResource>;
  // The last ID considered while more may follow it.
  resume?: string;
}>;

// The next matches after an ID. Without `windows` it reads on until it has
// `want` of them or nothing is left. With it, it may stop short of a match.
export async function scan(
  input: Readonly<{
    list: BdpStore["list"] & object;
    test: Test;
    after: string | undefined;
    want: number;
    windows?: number;
  }>,
): Promise<Scan> {
  const { list, test, want, windows = Number.POSITIVE_INFINITY } = input;
  const items: LiveResource[] = [];
  let { after } = input;
  // One more than wanted shows a paged reader whether the walk ends here.
  const sought = input.windows === undefined ? want : want + 1;
  for (let read = 0; read < windows; read++) {
    // Matches this sparse are worth reading a full window for.
    const limit = windowOf(read === 0 ? sought : LIMITS.pageMaximum);
    const window = await list({
      limit,
      ...(after === undefined ? {} : { after }),
    });
    for (const resource of window) {
      if (items.length === want && test(resource))
        return after === undefined ? { items } : { items, resume: after };
      if (test(resource)) items.push(resource);
      after = resource.id.id;
    }
    if (window.length < limit || items.length === sought) return { items };
  }
  return after === undefined ? { items } : { items, resume: after };
}
