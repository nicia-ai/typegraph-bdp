import { DurableObject } from "cloudflare:workers";
import { z } from "zod";

import { openDurableScope } from "../durable-scope.ts";
import { AppError, reportToConsole } from "../errors.ts";
import { accessSchema } from "../http/authentication.ts";
import { preflight } from "../http/cors.ts";
import { scopeUrlSchema } from "../http/discovery.ts";
import { missing, unavailable } from "../http/responses.ts";
import { parseWith } from "../parsing.ts";
import { assertNever } from "../result.ts";
import { workerReply } from "../worker-shell.ts";
import {
  createStoreShell,
  type StoreCreation,
  type StoreDeletion,
  type StoreStorage,
} from "./store-shell.ts";

// A created store keeps, beside its TypeGraph tables, the endpoint it was
// created at, which stays its scope URL for good, and the access it admits.
const STORE_PURPOSE =
  "A Beads Protocol store for trying the protocol out. It may be deleted at any time.";
const STORE_RECORD_KEY = "bdp:store";
const storeRecordSchema = z
  .strictObject({ endpoint: scopeUrlSchema, access: accessSchema })
  .readonly();
type StoreRecord = z.output<typeof storeRecordSchema>;
export type StoredRecord = z.input<typeof storeRecordSchema>;

function parseRecord(value: unknown): StoreRecord {
  const parsed = parseWith(storeRecordSchema, value);
  if (!parsed.ok)
    throw new AppError("internal", `Invalid store record: ${parsed.error}`);
  return parsed.value;
}

// The object's storage holds the store's TypeGraph tables and its record.
function objectStorage(
  storage: DurableObjectStorage,
): StoreStorage<StoreRecord, Request, Response> {
  return {
    hasRecord: async () => (await storage.get(STORE_RECORD_KEY)) !== undefined,
    readRecord: async () => parseRecord(await storage.get(STORE_RECORD_KEY)),
    openScope: ({ endpoint, access }) =>
      openDurableScope({
        storage,
        baseUrl: endpoint,
        access,
        about: STORE_PURPOSE,
      }),
    writeRecord: (record) =>
      storage.put(STORE_RECORD_KEY, {
        ...record,
        endpoint: record.endpoint.href,
      }),
    deleteAll: () => storage.deleteAll(),
  };
}

// One object holds one store, in a phase of the store lifecycle, and its shell
// carries out the effects each transition returns. An object the control plane
// never created, or has deleted, holds no store record and is absent. A store
// whose record cannot open is failed, never reset, so it answers 503 and
// retries the open on each request, and it can still be deleted. Every call
// but a request to an open store runs inside `blockConcurrencyWhile`, so the
// shell receives one event at a time.
export class BdpStoreObject extends DurableObject<Env> {
  readonly #shell = createStoreShell({
    storage: objectStorage(this.ctx.storage),
    report: reportToConsole,
  });

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const cause = crypto.randomUUID();
    void ctx.blockConcurrencyWhile(() => this.#shell.start(cause));
  }

  // The control plane calls this once, on the object of a freshly minted ID,
  // with a record it made itself.
  async create(record: StoredRecord, cause: string): Promise<StoreCreation> {
    const created = parseRecord(record);
    return this.ctx.blockConcurrencyWhile(() =>
      this.#shell.create(created, cause),
    );
  }

  // Erases the store's record and every table beside it.
  async destroy(cause: string): Promise<StoreDeletion> {
    return this.ctx.blockConcurrencyWhile(() => this.#shell.destroy(cause));
  }

  // An open store serves requests concurrently. In any other phase a request
  // may open the store, so no other event is delivered until it is answered.
  override async fetch(request: Request): Promise<Response> {
    const cause = crypto.randomUUID();
    if (request.method === "OPTIONS") return workerReply(preflight());
    const answer = async (): Promise<Response> => {
      const outcome = await this.#shell.request(request, cause);
      switch (outcome.kind) {
        case "served":
          return outcome.response;
        case "reply":
          return workerReply(
            outcome.reply === "missing" ? missing() : unavailable(),
          );
        default:
          return assertNever(outcome);
      }
    };
    return this.#shell.state().phase === "open" ?
        answer()
      : this.ctx.blockConcurrencyWhile(answer);
  }
}
