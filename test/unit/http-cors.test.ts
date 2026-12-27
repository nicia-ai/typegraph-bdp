import { readdirSync, readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { join, relative, resolve } from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { TypeGraphStore } from "../../src/adapters/typegraph.ts";
import {
  AppError,
  type FaultReporter,
  ValidationError,
} from "../../src/errors.ts";
import {
  CORS_REQUEST_HEADERS,
  CORS_RESPONSE_HEADERS,
} from "../../src/http/cors.ts";
import type { BdpStore } from "../../src/store.ts";
import { core, valueOf } from "./core-calls.ts";
import { listening, serve } from "./http-fixture.ts";
import { storageEngines } from "./storage-engines.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const browserOrigin = "https://reader.example";
const LOOPBACK = "http://127.0.0.1/";
// Fetch-spec CORS-safelisted names, which need no allow or expose entry, and
// forbidden request headers, which a browser sets itself.
// Browsers set these themselves, and let no page do so.
const FORBIDDEN_REQUEST_HEADERS = ["transfer-encoding"];
const SAFELISTED_REQUEST_HEADERS = [
  "accept",
  "content-language",
  "content-length",
];
const SAFELISTED_RESPONSE_HEADERS = [
  "cache-control",
  "content-language",
  "content-length",
  "content-type",
  "expires",
  "last-modified",
  "pragma",
];
// Hop-by-hop or CORS machinery that a browser script never reads.
const TRANSPORT_RESPONSE_HEADERS = ["allow", "connection", "vary"];

let store: TypeGraphStore;
beforeAll(async () => {
  const [engine] = storageEngines;
  if (engine === undefined) throw new TypeError("No storage engine");
  store = await engine.open();
  valueOf(
    await core(store, "create", {
      type: "note",
      body: {},
      requestedId: { kind: "exact", value: "item" },
    }),
  );
});
afterAll(() => store.close());

// A scope whose reads are counted.
function setup(authorize?: (request: Request) => Response | undefined) {
  const get = vi.fn<BdpStore["get"]>((input) => store.get(input));
  const { send } = serve({
    store: { ...store, get },
    ...(authorize === undefined ? {} : { authorize }),
  });
  return { get, send };
}

function crossOrigin(headers: Headers) {
  return {
    allowOrigin: headers.get("access-control-allow-origin"),
    expose: headers.get("access-control-expose-headers"),
    vary: headers.get("vary"),
  };
}

const expectedCrossOrigin = {
  allowOrigin: "*",
  expose: CORS_RESPONSE_HEADERS.join(", "),
  vary: "Accept, BDP-Version, BDP-Request-Metadata",
};

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? sourceFiles(path) : [path];
  });
}

// Outbound adapters set headers on requests they send, not on our responses.
function serverSources(): ReadonlyArray<
  Readonly<{ file: string; text: string }>
> {
  return sourceFiles(resolve(REPO_ROOT, "src"))
    .filter((file) => !relative(REPO_ROOT, file).startsWith("src/adapters/"))
    .map((file) => ({ file, text: readFileSync(file, "utf8") }));
}

function headerNames(pattern: RegExp): Map<string, string> {
  const found = new Map<string, string>();
  for (const { file, text } of serverSources())
    for (const match of text.matchAll(pattern)) {
      const name = match[1];
      if (name !== undefined)
        found.set(name.toLowerCase(), relative(REPO_ROOT, file));
    }
  return found;
}

describe("BDP HTTP cross-origin access", () => {
  it("answers a preflight on any path before authorization or routing", async () => {
    const authorize = vi.fn(() => new Response(null, { status: 401 }));
    const { get, send } = setup(authorize);
    for (const path of ["item", "-/list", "no/such/-/action", ""]) {
      const response = await send(path, {
        method: "OPTIONS",
        headers: {
          Origin: browserOrigin,
          "Access-Control-Request-Method": "PATCH",
          "Access-Control-Request-Headers": "if-match, content-type",
        },
      });
      expect({ path, status: response.status }).toStrictEqual({
        path,
        status: 204,
      });
      expect(response.headers.get("access-control-allow-methods")).toBe(
        "GET, HEAD, POST",
      );
      expect(response.headers.get("access-control-allow-headers")).toBe(
        CORS_REQUEST_HEADERS.join(", "),
      );
      expect(response.headers.get("access-control-max-age")).toBe("86400");
      expect(crossOrigin(response.headers)).toStrictEqual(expectedCrossOrigin);
    }
    expect(authorize).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
  });

  it("lets a browser read every reply: success, not-modified, refusal, rejection, and fault", async () => {
    const { send } = setup();
    const read = await send("item");
    const notModified = await send("item", {
      headers: { "If-None-Match": read.headers.get("etag") ?? "" },
    });
    const missing = await send("no/-/such");
    const rejected = await setup(
      () => new Response(null, { status: 401 }),
    ).send("item");
    const failing = serve({
      store: {
        ...store,
        get: () => Promise.reject(new AppError("internal", "store closed")),
      },
    });
    const fault = await failing.send("item");
    const replies = { read, notModified, missing, rejected, fault };
    expect(
      Object.fromEntries(
        Object.entries(replies).map(([name, response]) => [
          name,
          { status: response.status, ...crossOrigin(response.headers) },
        ]),
      ),
    ).toStrictEqual({
      read: { status: 200, ...expectedCrossOrigin },
      notModified: { status: 304, ...expectedCrossOrigin },
      missing: { status: 404, ...expectedCrossOrigin },
      rejected: { status: 401, ...expectedCrossOrigin },
      fault: { status: 500, ...expectedCrossOrigin },
    });
  });

  it("lets a browser read a transport refusal raised before the handler runs", async () => {
    const handle = () =>
      Promise.reject(new AppError("internal", "unreachable"));
    await listening({ baseUrl: LOOPBACK, handle }, async (port) => {
      const reply = await new Promise<{
        status: number | undefined;
        headers: Headers;
      }>((done, fail) => {
        const outgoing = httpRequest(
          { host: "127.0.0.1", port, path: "/a\\b", method: "GET" },
          (incoming) => {
            incoming.resume();
            const headers = new Headers();
            for (const [name, value] of Object.entries(incoming.headers))
              if (typeof value === "string") headers.set(name, value);
            done({ status: incoming.statusCode, headers });
          },
        );
        outgoing.on("error", fail);
        outgoing.end();
      });
      expect({
        status: reply.status,
        ...crossOrigin(reply.headers),
      }).toStrictEqual({ status: 400, ...expectedCrossOrigin });
    });
  });

  it("reports a validation error escaping the handler and answers it as a fault, not a refusal", async () => {
    const leaked = new ValidationError("internal detail");
    const reportFault = vi.fn<FaultReporter>();
    const handle = () => Promise.reject(leaked);
    await listening(
      { baseUrl: LOOPBACK, handle, reportFault },
      async (port) => {
        const reply = await fetch(`http://127.0.0.1:${String(port)}/item`);
        expect(reply.status).toBe(500);
        expect(await reply.text()).not.toContain("internal detail");
        expect(reportFault).toHaveBeenCalledOnce();
        const [report] = reportFault.mock.calls[0] ?? [];
        expect(report?.error).toBe(leaked);
        expect(report?.cause).toMatch(/^[\da-f-]{36}$/u);
      },
    );
  });

  it("allows every request header the server reads and exposes every response header it sets", () => {
    const allowed = new Set(
      [
        ...CORS_REQUEST_HEADERS,
        ...SAFELISTED_REQUEST_HEADERS,
        ...FORBIDDEN_REQUEST_HEADERS,
      ].map((name) => name.toLowerCase()),
    );
    const read = headerNames(/headers\s*\.\s*(?:get|has)\(\s*"([^"]+)"/g);
    const unlisted = [...read].filter(
      ([name]) =>
        !allowed.has(name) && !TRANSPORT_RESPONSE_HEADERS.includes(name),
    );
    expect(read.size).toBeGreaterThan(5);
    expect(
      unlisted,
      "request headers missing from the preflight",
    ).toStrictEqual([]);

    const exposed = new Set(
      [
        ...CORS_RESPONSE_HEADERS,
        ...SAFELISTED_RESPONSE_HEADERS,
        ...TRANSPORT_RESPONSE_HEADERS,
      ].map((name) => name.toLowerCase()),
    );
    const set = headerNames(
      /headers\s*\.\s*(?:set|append)\(\s*"((?!access-control-)[^"]+)"/gi,
    );
    const hidden = [...set].filter(([name]) => !exposed.has(name));
    expect(set.size).toBeGreaterThan(3);
    expect(hidden, "response headers hidden from browsers").toStrictEqual([]);
  });
});
