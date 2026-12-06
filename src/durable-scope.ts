import { z } from "zod";

import openapiModule from "../conformance/upstream/core.openapi.json";
import { createDurableObjectStore } from "./adapters/typegraph/durable-object.ts";
import { AppError } from "./errors.ts";
import { type Access, authorizationFor } from "./http/authentication.ts";
import { type BdpHandler, openBdpHandler } from "./http/handler.ts";

// The Text rule in each wrangler config bundles the vendored document as its
// exact bytes rather than the parsed object TypeScript infers for a JSON import.
const bundledOpenapi = z.string().safeParse(openapiModule);
if (!bundledOpenapi.success)
  throw new AppError(
    "internal",
    "The OpenAPI document was not bundled as text",
  );
const openapi = bundledOpenapi.data;

// A versioned BDP scope on a Durable Object's own SQLite storage, admitting
// requests by its access.
export async function openDurableScope(
  options: Readonly<{
    storage: DurableObjectStorage;
    baseUrl: URL;
    access: Access;
  }>,
): Promise<BdpHandler> {
  const { storage, baseUrl, access } = options;
  const service = await createDurableObjectStore({ storage });
  return openBdpHandler({
    service,
    baseUrl,
    ...authorizationFor(access),
    revisionModel: "versioned",
    openapi,
  });
}
