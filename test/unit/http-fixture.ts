import type { AddressInfo } from "node:net";

import type { FaultReport } from "../../src/errors.ts";
import {
  type BdpHandler,
  type BdpHandlerOptions,
  openBdpHandler,
  type ScopeModel,
} from "../../src/http/handler.ts";
import { createNodeServer } from "../../src/node-server.ts";

export const SCOPE_URL = "https://example.test/scope/";

type ServeOptions = ScopeModel &
  Partial<Omit<BdpHandlerOptions, keyof ScopeModel>>;
export type Send = (path: string, init?: RequestInit) => Promise<Response>;
export type Served = Readonly<{
  handle: BdpHandler;
  // Paths resolve against the scope base.
  send: Send;
  // Every fault the handler reports, unless the caller supplies a reporter.
  faults: ReadonlyArray<FaultReport>;
}>;

// One scope's handler, in process, with an empty catalog unless one is given.
export async function serve(options: ServeOptions): Promise<Served> {
  const { baseUrl = SCOPE_URL } = options;
  const faults: FaultReport[] = [];
  const handle = await openBdpHandler({
    openapi: "{}",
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
