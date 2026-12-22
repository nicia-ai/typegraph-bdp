import { z } from "zod";

import {
  type Fault,
  type JsonValue,
  metadataSchema,
  type ResourceState,
} from "../../contracts.ts";
import { sameJson } from "../../domain/json.ts";
import { err, ok, type Result } from "../../result.ts";
import { RECORD } from "./types.ts";
import { linkTargets, niciaRecordId, writableField } from "./wire.ts";

// The smallest record write that turns one body into another. It names only
// what changed, so a value Nicia serves but cannot be sent stays as it is.

const recordBody = z.object({
  kind: z.string().optional(),
  label: z.string().optional(),
  fields: metadataSchema.default({}),
  links: metadataSchema.default({}),
});

const refuse = (detail: string): Result<never, Fault> =>
  err({ code: "validation-failed", detail });

// Each member that differs as `schema` reads it, and `absent` for one now gone.
function changes(
  input: Readonly<{
    at: string;
    before: Readonly<Record<string, JsonValue>>;
    after: Readonly<Record<string, JsonValue>>;
    schema: z.ZodType<JsonValue>;
    absent: JsonValue;
  }>,
): Result<Readonly<Record<string, JsonValue>>, Fault> {
  const { at, before, after, schema, absent } = input;
  const changed: [string, JsonValue][] = [];
  for (const [name, value] of Object.entries(after)) {
    if (Object.hasOwn(before, name) && sameJson(before[name] ?? null, value))
      continue;
    const writable = schema.safeParse(value);
    if (!writable.success)
      return refuse(`body/${at}/${name} is no value a Nicia write can state`);
    changed.push([name, writable.data]);
  }
  for (const name of Object.keys(before))
    if (!Object.hasOwn(after, name)) changed.push([name, absent]);
  return ok(Object.fromEntries(changed));
}

// The write's body, empty when nothing is to be written.
export function editOf(
  input: Readonly<{ id: string; before?: ResourceState; after: ResourceState }>,
): Result<Readonly<Record<string, JsonValue>>, Fault> {
  const { id, before, after } = input;
  if (!niciaRecordId.safeParse(id).success)
    return err({
      code: "invalid-parameter",
      detail: `${id} is no record ID: lowercase letters and digits, joined by hyphens`,
    });
  if (after.type !== RECORD.type || after.authority !== RECORD.authority)
    return refuse(`A Brain keeps only resources of type ${RECORD.type}`);
  if (!sameJson(before?.metadata ?? {}, after.metadata ?? {}))
    return refuse("metadata is written only by Nicia");
  const from = recordBody.parse(before?.body ?? {});
  const to = recordBody.parse(after.body);
  for (const name of ["kind", "label"] as const)
    if (from[name] !== undefined && to[name] === undefined)
      return refuse(`A record keeps its ${name} once it has one`);
  const fields = changes({
    at: "fields",
    before: from.fields,
    after: to.fields,
    schema: writableField,
    absent: null,
  });
  if (!fields.ok) return fields;
  const links = changes({
    at: "links",
    before: from.links,
    after: to.links,
    schema: linkTargets,
    absent: [],
  });
  if (!links.ok) return links;
  return ok({
    ...(to.kind === undefined || to.kind === from.kind ?
      {}
    : { kind: to.kind }),
    ...(to.label === undefined || to.label === from.label ?
      {}
    : { label: to.label }),
    ...(Object.keys(fields.value).length === 0 ? {} : { fields: fields.value }),
    ...(Object.keys(links.value).length === 0 ? {} : { links: links.value }),
  });
}
