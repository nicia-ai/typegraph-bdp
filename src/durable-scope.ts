import { createDurableObjectStore } from "./adapters/typegraph/durable-object.ts";
import { type Access, authorizationFor } from "./http/authentication.ts";
import { type BdpHandler, createBdpHandler } from "./http/handler.ts";

// A versioned BDP scope on a Durable Object's own SQLite storage, admitting
// requests by its access.
export async function openDurableScope(
  options: Readonly<{
    storage: DurableObjectStorage;
    baseUrl: URL;
    access: Access;
    about?: string;
  }>,
): Promise<BdpHandler> {
  const { storage, baseUrl, access, about } = options;
  return createBdpHandler({
    store: await createDurableObjectStore({ storage }),
    baseUrl,
    ...(about === undefined ? {} : { about }),
    ...authorizationFor(access),
  });
}
