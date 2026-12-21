import type { TypeWrites } from "../../engine/implementation.ts";
import { actorOf } from "../actors.ts";
import { createWith } from "../writes.ts";

// A comment is attributed to whoever creates it.
export const annotationWrites: TypeWrites = {
  Comment: {
    create: createWith(({ provenance }) => ({ author: actorOf(provenance) })),
  },
};
