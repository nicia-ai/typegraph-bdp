import { z } from "zod";

import type { Fault, JsonValue, LiveResource } from "../contracts.ts";
import { jsonValueSchema } from "../contracts.ts";
import { invalid } from "../domain/fault.ts";
import { memberOf } from "../domain/json.ts";
import type { Catalog } from "../domain/packages/catalog.ts";
import { resolveWrittenType, typeOf } from "../domain/packages/resolution.ts";
import { typeKey } from "../domain/packages/schemas.ts";
import { parseJson } from "../parsing.ts";
import { err, ok, type Result } from "../result.ts";
import { type Pairs } from "./query.ts";

// The equalities that narrow a List: `type=Name` and `body.FIELD=scalar`.

const TYPE = "type";
const BODY = "body.";

export const predicatesSchema = z
  .array(z.tuple([z.string(), z.string()]).readonly())
  .readonly();
export type Predicates = z.infer<typeof predicatesSchema>;
export type Test = (resource: LiveResource) => boolean;

const isPredicate = (name: string): boolean =>
  name === TYPE || name.startsWith(BODY);

// Separates the predicates from the controls a route reads for itself.
export const splitPredicates = (
  query: Pairs,
): Readonly<{ predicates: Predicates; controls: Pairs }> => ({
  predicates: query.filter(([name]) => isPredicate(name)),
  controls: query.filter(([name]) => !isPredicate(name)),
});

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

// Resources of exactly the type a name resolves to, and of none refining it.
function ofType(catalog: Catalog, name: string): Result<Test, Fault> {
  const resolved = resolveWrittenType(catalog, { type: name });
  if (!resolved.ok)
    return err({ ...resolved.error, code: "invalid-parameter" });
  const wanted = typeKey(typeOf(resolved.value));
  return ok((resource) => typeKey(resource) === wanted);
}

function ofField(field: string, text: string): Result<Test, Fault> {
  if (field === "") return invalid("A body predicate names one field");
  const wanted = readScalar(text);
  return wanted.ok ?
      ok(({ body }) => {
        const found = memberOf(body, field);
        return found !== undefined && found === wanted.value;
      })
    : invalid(`${BODY}${field} ${wanted.error}`);
}

const READS_AS_JSON = /^\s*["[{0-9-]/u;

// One JSON scalar, or the bare text where nothing says it was meant as JSON. A
// number no stored value can hold is still a number, and equals none of them.
function readScalar(text: string): Result<JsonValue | undefined, string> {
  const parsed = parseJson(text);
  const value =
    parsed.ok ? jsonValueSchema.safeParse(parsed.value).data : undefined;
  if (value === undefined) {
    if (!parsed.ok && parsed.error.kind === "precision") return ok(undefined);
    return READS_AS_JSON.test(text) ? err("must be a JSON scalar") : ok(text);
  }
  return typeof value === "object" && value !== null ?
      err("compares only with a JSON scalar")
    : ok(value);
}
