import { z } from "zod";

import {
  type Filter,
  filterSchema,
  type PageCursor,
  pageCursorSchema,
  type ResourceId,
  resourceIdSchema,
  selectorSchema,
} from "../contracts.ts";
import { canonicalFilter } from "../domain/resource-value.ts";
import type { ResourceProjection } from "../domain/selector.ts";
import { parseJsonWith } from "../parsing.ts";
import { assertNever, err, ok, type Result } from "../result.ts";

// `enumerate` and `revisions` continue at their own URL. The cursor a page
// carries names the read it continues: its target, the selection and
// projection its first page carried, and the store's position in the cut that
// page read. The store signs its position and binds it to the filter, so a
// token whose filter was altered is refused there.
const continuationSchema = z.discriminatedUnion("read", [
  z
    .strictObject({
      read: z.literal("enumerate"),
      where: filterSchema.optional(),
      projection: selectorSchema.optional(),
      position: pageCursorSchema,
    })
    .readonly(),
  z
    .strictObject({
      read: z.literal("revisions"),
      id: resourceIdSchema,
      projection: selectorSchema.optional(),
      position: pageCursorSchema,
    })
    .readonly(),
]);
export type Continuation = z.infer<typeof continuationSchema>;

// The read a request names: its target and the selection it sent, if any.
export type ReadTarget =
  | Readonly<{ read: "enumerate"; where?: Filter }>
  | Readonly<{ read: "revisions"; id: ResourceId }>;

const tokenPattern = /^[\w-]+$/u;

export function continuationCursor(continuation: Continuation): PageCursor {
  return pageCursorSchema.parse(
    Buffer.from(JSON.stringify(continuation)).toString("base64url"),
  );
}

// The read an `after` continues. A cursor for another read or target, or one a
// selection the request repeats differently, is refused; a request that sends
// `after` alone continues the selection the cursor carries.
export function resumeRead(
  input: Readonly<{
    token: string;
    target: ReadTarget;
    projection: ResourceProjection | undefined;
  }>,
): Result<Continuation, string> {
  const { token, target, projection } = input;
  const parsed =
    tokenPattern.test(token) ?
      parseJsonWith(
        Buffer.from(token, "base64url").toString("utf8"),
        continuationSchema,
      )
    : undefined;
  if (parsed?.ok !== true) return err("Malformed cursor");
  const continuation = parsed.value;
  if (!sameTarget(continuation, target))
    return err("The cursor continues a different read");
  if (
    target.read === "enumerate" &&
    continuation.read === "enumerate" &&
    target.where !== undefined &&
    !sameFilter(target.where, continuation.where)
  )
    return err("The cursor continues a different selection");
  if (
    projection !== undefined &&
    !sameProjection(projection, continuationProjection(continuation))
  )
    return err("The cursor continues a different projection");
  return ok(continuation);
}

function sameTarget(continuation: Continuation, target: ReadTarget): boolean {
  switch (continuation.read) {
    case "enumerate":
      return target.read === "enumerate";
    case "revisions":
      return target.read === "revisions" && target.id === continuation.id;
    default:
      return assertNever(continuation);
  }
}

const sameFilter = (requested: Filter, carried: Filter | undefined): boolean =>
  canonicalFilter(requested) === canonicalFilter(carried ?? []);

const sameProjection = (
  requested: ResourceProjection,
  carried: ResourceProjection | undefined,
): boolean =>
  JSON.stringify(projectionParts(requested)) ===
  JSON.stringify(projectionParts(carried ?? {}));

const projectionParts = (projection: ResourceProjection) => ({
  include: projection.include ?? [],
  omit: projection.omit ?? [],
});

export const continuationProjection = (
  continuation: Continuation,
): ResourceProjection | undefined =>
  continuation.projection === undefined ?
    undefined
  : {
      include: continuation.projection.include,
      omit: continuation.projection.omit,
    };

// The projection a continuation carries, with absent parts left out.
export const carriedProjection = (
  projection: ResourceProjection | undefined,
): Readonly<{ projection?: ResourceProjection }> =>
  projection === undefined ?
    {}
  : {
      projection: {
        ...(projection.include === undefined ?
          {}
        : { include: projection.include }),
        ...(projection.omit === undefined ? {} : { omit: projection.omit }),
      },
    };
