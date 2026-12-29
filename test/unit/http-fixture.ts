import type { AddressInfo } from "node:net";

import { expect } from "vitest";
import { z } from "zod";

import { problemSchema } from "../../src/contracts/calls.ts";
import type { FaultReport } from "../../src/errors.ts";
import {
  type BdpHandler,
  type BdpHandlerOptions,
  createBdpHandler,
} from "../../src/http/handler.ts";
import { createNodeServer } from "../../src/node-server.ts";
import { parseJsonWith } from "../../src/parsing.ts";

export const SCOPE_URL = "https://example.test/scope/";

type ServeOptions = Omit<BdpHandlerOptions, "baseUrl"> &
  Partial<Pick<BdpHandlerOptions, "baseUrl">>;
type Send = (path: string, init?: RequestInit) => Promise<Response>;
export type Served = Readonly<{
  handle: BdpHandler;
  // Paths resolve against the scope base.
  send: Send;
  // Every fault the handler reports, unless the caller supplies a reporter.
  faults: ReadonlyArray<FaultReport>;
}>;

// One scope's handler, in process.
export function serve(options: ServeOptions): Served {
  const { baseUrl = SCOPE_URL } = options;
  const faults: FaultReport[] = [];
  const handle = createBdpHandler({
    reportFault: (report) => faults.push(report),
    ...options,
    baseUrl,
  });
  return {
    handle,
    send: (path, init) => handle(new Request(new URL(path, baseUrl), init)),
    faults,
  };
}

// Runs `run` against a loopback Node listener, then closes every connection.
export async function listening(
  options: Parameters<typeof createNodeServer>[0],
  run: (port: number) => Promise<void>,
): Promise<void> {
  const server = createNodeServer(options);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  try {
    const address: AddressInfo | string | null = server.address();
    if (address === null || typeof address === "string")
      throw new TypeError("The server has no TCP address");
    await run(address.port);
  } finally {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  }
}

export const accepting = (type: string): RequestInit => ({
  headers: { accept: type },
});

export const JSON_TYPE = "application/json";
export const JSONL_TYPE = "application/jsonl";
export const PAGE_TYPE = "application/json;bdp=page";

// A POST of a JSON value, asking for a JSON reply.
export const jsonRequest = (value: unknown): RequestInit => ({
  method: "POST",
  headers: { "content-type": JSON_TYPE, accept: JSON_TYPE },
  body: JSON.stringify(value),
});

const CORE_CALL = "sys/packages/core";
export const callPath = (member: string): string =>
  `${CORE_CALL}/${member}/-/call`;

// The address a reply continues at, if another window remains.
export const nextOf = (response: Response): string | undefined =>
  /<([^>]+)>; rel="next"/u.exec(response.headers.get("link") ?? "")?.[1];

// The value a Markdown document carries in its front matter.
export const frontMatterOf = (markdown: string): unknown =>
  jsonOf(/^---\n(.*?)\n---\n/su.exec(markdown)?.[1] ?? "", z.unknown());

export function jsonOf<S extends z.ZodType>(
  text: string,
  schema: S,
): z.output<S> {
  const value = parseJsonWith(text, schema);
  if (!value.ok) throw new TypeError(`Unexpected ${text}: ${value.error}`);
  return value.value;
}

export const bodyOf = async <S extends z.ZodType>(
  response: Response,
  schema: S,
): Promise<z.output<S>> => jsonOf(await response.text(), schema);

// The records of a JSON Lines body, every line ended.
export async function linesOf<S extends z.ZodType>(
  response: Response,
  schema: S,
): Promise<ReadonlyArray<z.output<S>>> {
  expect({
    status: response.status,
    type: response.headers.get("content-type"),
  }).toStrictEqual({ status: 200, type: JSONL_TYPE });
  const text = await response.text();
  if (text === "") return [];
  expect(text.endsWith("\n")).toBe(true);
  return text
    .slice(0, -1)
    .split("\n")
    .map((line) => jsonOf(line, schema));
}

export async function expectProblem(
  response: Response,
  expected: Readonly<{
    status: number;
    code: string;
    detail?: unknown;
    stdlibReason?: string;
  }>,
  // Names the case in a failure, when one test checks many.
  label = "",
): Promise<void> {
  const problem = await bodyOf(response, problemSchema);
  expect({ label, ...problem, status: response.status }).toMatchObject({
    label,
    ...expected,
    type: `tag:bdp.dev,2026:problem/${expected.code}`,
  });
  expect(problem.status).toBe(response.status);
  expect(response.headers.get("content-type")).toBe("application/problem+json");
}
