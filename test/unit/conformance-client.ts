import { expect } from "vitest";
import type { z } from "zod";

import { type Resource, resourceSchema } from "../../src/contracts.ts";
import { replySchema } from "../../src/contracts/calls.ts";
import type { Condition } from "../../src/contracts/conditions.ts";
import type { ConformanceScope } from "./conformance-harnesses.ts";
import { bodyOf, callPath, JSON_TYPE, PAGE_TYPE } from "./http-fixture.ts";

// How the shared cases reach a scope: only as a client does.

type Settled = z.output<typeof replySchema>;

export type Case = (scope: ConformanceScope) => Promise<void>;

export const getJson = (
  scope: ConformanceScope,
  path: string,
): Promise<Response> => scope.send(path, { headers: { accept: JSON_TYPE } });

export const getPage = (
  scope: ConformanceScope,
  path: string,
): Promise<Response> => scope.send(path, { headers: { accept: PAGE_TYPE } });

export const postJson = (
  scope: ConformanceScope,
  path: string,
  body: unknown,
  accept = JSON_TYPE,
): Promise<Response> =>
  scope.send(path, {
    method: "POST",
    headers: { "content-type": JSON_TYPE, accept },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

// A Call with a JSON reply, settled however it settles.
export async function call(
  scope: ConformanceScope,
  operation: string,
  request: Readonly<Record<string, unknown>>,
): Promise<Settled> {
  return bodyOf(await postJson(scope, operation, request), replySchema);
}

export const core = (
  scope: ConformanceScope,
  member: string,
  args: Readonly<Record<string, unknown>>,
): Promise<Settled> => call(scope, callPath(member), { arguments: args });

export const stdlib = (
  scope: ConformanceScope,
  member: string,
  args: Readonly<Record<string, unknown>>,
): Promise<Settled> =>
  call(scope, `sys/packages/stdlib/${member}/-/call`, { arguments: args });

export function successOf(reply: Settled): unknown {
  expect(reply.outcome.kind).toBe("success");
  return reply.outcome.kind === "success" ? reply.outcome.value : undefined;
}

export async function createNote(
  scope: ConformanceScope,
  id: string,
  body: Readonly<Record<string, unknown>> = { title: id },
): Promise<Resource> {
  return resourceSchema.parse(
    successOf(
      await core(scope, "create", {
        ...scope.note,
        body,
        requestedId: { kind: "exact", value: scope.idOf(id) },
      }),
    ),
  );
}

export const isNote = ({ note }: ConformanceScope): Condition => ({
  kind: "is-type",
  type: note,
});

export async function show(
  scope: ConformanceScope,
  id: string,
): Promise<Resource> {
  return bodyOf(await getJson(scope, id), resourceSchema);
}
