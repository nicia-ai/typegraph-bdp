import {
  type Fault,
  type Resource,
  type ResourceId,
  resourceIdSchema,
  resourceSchema,
} from "../../src/contracts.ts";
import { callRequestSchema, type Reply } from "../../src/contracts/calls.ts";
import type { ChangeEvent } from "../../src/contracts/transfer.ts";
import { AppError } from "../../src/errors.ts";
import { ok, requireDefined, type Result } from "../../src/result.ts";
import type { BdpStore } from "../../src/store.ts";
import { fullPage, success } from "./storage-engines.ts";

// Calls and whole reads against a store, as the HTTP face would make them.

type Caller = Required<Pick<BdpStore, "call">>;

export const idOf = (id: string): ResourceId => resourceIdSchema.parse(id);

export const coreOperation = (member: string): ResourceId =>
  idOf(`sys/packages/core/${member}`);

// One Call with a JSON reply. `request` may hold any member of a CallRequest.
export async function send(
  { call }: Caller,
  operation: ResourceId,
  request: Readonly<Record<string, unknown>>,
): Promise<Result<Reply, Fault>> {
  const result = await call.call({
    operation,
    request: callRequestSchema.parse(request),
    format: "json",
  });
  return result.ok ? ok(result.value.reply) : result;
}

export const core = (
  store: Caller,
  member: "create" | "update" | "delete" | "list" | "show",
  args: Readonly<Record<string, unknown>>,
): Promise<Result<Reply, Fault>> =>
  send(store, coreOperation(member), { arguments: args });

// The value of a reply that succeeded.
export function valueOf(result: Result<Reply, Fault>): unknown {
  const { outcome } = success(result);
  if (outcome.kind === "success") return outcome.value;
  throw new AppError(
    "internal",
    `Expected a successful call: ${JSON.stringify(outcome)}`,
  );
}

export const resourceOf = (result: Result<Reply, Fault>): Resource =>
  resourceSchema.parse(valueOf(result));

// The code of the problem a Call was refused with or settled as.
export function problemCode(result: Result<Reply, Fault>): string | undefined {
  if (!result.ok) return result.error.code;
  const { outcome } = result.value;
  return outcome.kind === "fault" ? outcome.problem.code : undefined;
}

export function problemDetail(
  result: Result<Reply, Fault>,
): string | undefined {
  if (!result.ok) return result.error.detail;
  const { outcome } = result.value;
  return outcome.kind === "fault" ? outcome.problem.detail : undefined;
}

// Every event of the change log, read through its first head.
export async function wholeLog({
  changes,
}: Required<Pick<BdpStore, "changes">>): Promise<ReadonlyArray<ChangeEvent>> {
  const events: ChangeEvent[] = [];
  for (;;) {
    const { items, head } = await changes.read({
      after: events.length,
      limit: fullPage.limit,
    });
    events.push(...items);
    if (events.length >= head) return events;
    requireDefined(items[0], "The change log stopped before its head");
  }
}

export async function exported(
  store: Required<Pick<BdpStore, "export">>,
  history: boolean,
): Promise<ReadonlyArray<Resource>> {
  const segment = success(
    await store.export({ mode: history ? "history" : "current" }),
  );
  const records: Resource[] = [];
  for await (const batch of segment.records) records.push(...batch);
  return records;
}
