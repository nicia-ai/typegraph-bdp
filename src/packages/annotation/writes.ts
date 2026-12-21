import type { TypeWrites } from "../../engine/implementation.ts";
import { ok } from "../../result.ts";
import { actorOf } from "../actors.ts";
import { completing } from "../writes.ts";

// A comment is attributed to whoever creates it, and a bead that becomes one
// to whoever makes it so. An edit keeps the attribution it has.
export const annotationWrites: TypeWrites = {
  Comment: {
    create: completing((body, { provenance }) =>
      Promise.resolve(ok({ ...body, author: actorOf(provenance) })),
    ),
    update: completing((body, { provenance }) =>
      Promise.resolve(ok({ author: actorOf(provenance), ...body })),
    ),
  },
};
