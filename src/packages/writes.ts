import type { Fault, Metadata } from "../contracts.ts";
import { isJsonObject } from "../domain/json.ts";
import {
  faulted,
  type Implementation,
  type OperationContext,
  type Planned,
} from "../engine/implementation.ts";
import { ok, type Result } from "../result.ts";

// Core's write of a type, with the body it would leave completed or refused
// first. The body may gain or lose members only the service writes: the caller's
// edit was already refused if it assigned one.
export const completing = (
  complete: (
    body: Metadata,
    context: OperationContext,
    planned: Planned,
  ) => Promise<Result<Metadata, Fault>>,
): Implementation => ({
  prepare: ({ arguments: args }) =>
    ok(async (context) => {
      const { planned } = context;
      if (planned === undefined || !isJsonObject(planned.body))
        return context.proceed(args);
      const body = await complete(planned.body, context, planned);
      return body.ok ? context.complete(body.value) : faulted(body.error);
    }),
});
