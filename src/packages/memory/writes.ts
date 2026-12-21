import type { Fault, Metadata, ResourceRef } from "../../contracts.ts";
import { type ComputedView, isInstance } from "../../domain/computed.ts";
import { sameJson, toJson } from "../../domain/json.ts";
import type { PackageExtension } from "../../domain/packages/extension.ts";
import { localTarget } from "../../domain/references.ts";
import type { TypeWrites } from "../../engine/implementation.ts";
import { err, ok } from "../../result.ts";
import { completing } from "../writes.ts";
import { EXTERNAL_SOURCES, REFERENCES, referencesIn } from "./links.ts";
import { MEMORY } from "./types.ts";

// The context a memory cites. A citation is checked as it is added and may
// dangle once what it names is retired.

const CITATIONS = [REFERENCES, EXTERNAL_SOURCES] as const;

function citationProblem(
  view: ComputedView,
  reference: ResourceRef,
): Fault | undefined {
  const id = localTarget(reference);
  if (id === undefined || reference.rev !== undefined)
    return {
      code: "validation-failed",
      detail: "A citation is an unpinned reference within this scope",
    };
  return view.resource(id) === undefined ?
      { code: "referential-integrity", detail: `${id} is not a live resource` }
    : undefined;
}

const citing = completing(async (body, context, { current }) => {
  const view = await context.view();
  for (const property of CITATIONS) {
    const known = current === undefined ? [] : referencesIn(current, property);
    for (const reference of referencesIn({ body }, property)) {
      const kept = known.some((other) =>
        sameJson(toJson(other) ?? null, toJson(reference) ?? null),
      );
      const problem = kept ? undefined : citationProblem(view, reference);
      if (problem !== undefined) return err(problem);
    }
  }
  return ok<Metadata>(body);
});

export const memoryWrites: TypeWrites = {
  Memory: { create: citing, update: citing },
};

export const memoryRules: PackageExtension = {
  invariants: {
    // A reference between two memories belongs to the one that makes it.
    Memory: (memory, view) => {
      const cites = (property: string) =>
        referencesIn(memory, property).map(localTarget);
      if (CITATIONS.some((name) => cites(name).includes(memory.id.id)))
        return {
          code: "validation-failed",
          detail: "A memory cannot cite itself",
        };
      const misplaced = cites(EXTERNAL_SOURCES).find((id) => {
        const source = view.resource(id ?? "");
        return source !== undefined && isInstance(view, source, MEMORY);
      });
      return misplaced === undefined ? undefined : (
          {
            code: "validation-failed",
            detail: `${misplaced} is a Memory and stores its own references`,
          }
        );
    },
  },
};
