import { z } from "zod";

import { isInstance, ownersOf, refTo } from "../../domain/computed.ts";
import { valueOf } from "../../engine/implementation.ts";
import { actorOf } from "../actors.ts";
import {
  linkable,
  located,
  operation,
  referenceSchema,
  refused,
  shown,
} from "../operation.ts";
import { ANNOTATION_TARGET, COMMENT } from "./types.ts";

// A caller proves no more than what its provenance asserts, so it can be
// attributed nothing else.
export const addComment = operation(
  z.strictObject({
    target: referenceSchema,
    body: z.string(),
    author: z.string().optional(),
  }),
  async (context, { target, body, author }) => {
    if (author !== undefined && author !== actorOf(context.provenance))
      return refused(
        "forbidden",
        "A comment can be attributed only to the actor creating it",
      );
    const found = await linkable(context, target);
    if (!found.ok) return found;
    return valueOf(
      await context.create({
        ...COMMENT,
        body: { target: refTo(found.value.id.id), body },
      }),
    );
  },
);

export const listComments = operation(
  z.strictObject({ ref: referenceSchema.optional() }),
  async (context, { ref }) => {
    const view = await context.view();
    if (ref === undefined)
      return shown(
        context,
        view.resources.filter((item) => isInstance(view, item, COMMENT)),
      );
    const target = await located(context, ref);
    return target.ok ?
        shown(
          context,
          ownersOf({
            view,
            id: target.value.id.id,
            type: COMMENT,
            property: ANNOTATION_TARGET,
          }),
        )
      : target;
  },
);
