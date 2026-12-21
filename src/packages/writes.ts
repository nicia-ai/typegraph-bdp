import type { Metadata } from "../contracts.ts";
import { isJsonObject } from "../domain/json.ts";
import type {
  Implementation,
  OperationContext,
} from "../engine/implementation.ts";
import { ok } from "../result.ts";

// A creation that sets members only the service writes, before Core's own
// effect. The caller's body was already refused if it assigned one.
export const createWith = (
  members: (context: OperationContext) => Metadata,
): Implementation => ({
  prepare: ({ arguments: args }) =>
    ok((context) => {
      const { body = {} } = args;
      return context.proceed(
        isJsonObject(body) ?
          { ...args, body: { ...body, ...members(context) } }
        : args,
      );
    }),
});
