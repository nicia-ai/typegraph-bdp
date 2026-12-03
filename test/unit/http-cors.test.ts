import { readdirSync, readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { join, relative, resolve } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { AppError } from "../../src/errors.ts";
import {
  CORS_REQUEST_HEADERS,
  CORS_RESPONSE_HEADERS,
} from "../../src/http/cors.ts";
import { createBdpHandler } from "../../src/http/handler.ts";
import { createNodeServer } from "../../src/node-server.ts";
import { ok } from "../../src/result.ts";
import type { BdpStore } from "../../src/store.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const baseUrl = "https://example.test/scope/";
const browserOrigin = "https://reader.example";
const resource = {
  id: { id: "item", rev: "r1" },
  type: "note",
  body: {},
} as const;

// Fetch-spec CORS-safelisted names, which need no allow or expose entry.
const SAFELISTED_REQUEST_HEADERS = ["accept", "content-language"];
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

function setup(authorize?: (request: Request) => Response | undefined) {
  const get = vi.fn<BdpStore["get"]>().mockResolvedValue(ok(resource));
  const handle = createBdpHandler({
    baseUrl,
    openapi: "{}",
    revisionModel: "versioned",
    idModel: "permanent",
    service: { get },
    reportFault: () => undefined,
    ...(authorize === undefined ? {} : { authorize }),
  });
  return { get, handle };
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
  vary: "Accept, format",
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
    const { get, handle } = setup(authorize);
    for (const path of ["item", "-/list", "no/such/-/action", ""]) {
      const response = await handle(
        new Request(`${baseUrl}${path}`, {
          method: "OPTIONS",
          headers: {
            Origin: browserOrigin,
            "Access-Control-Request-Method": "PATCH",
            "Access-Control-Request-Headers": "if-match, content-type",
          },
        }),
      );
      expect({ path, status: response.status }).toStrictEqual({
        path,
        status: 204,
      });
      expect(response.headers.get("access-control-allow-methods")).toBe(
        "GET, HEAD, POST, PUT, PATCH, DELETE",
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
    const { handle } = setup();
    const read = await handle(new Request(`${baseUrl}item`));
    const notModified = await handle(
      new Request(`${baseUrl}item`, { headers: { "If-None-Match": '"r1"' } }),
    );
    const missing = await handle(new Request(`${baseUrl}no/-/such`));
    const rejected = await setup(
      () => new Response(null, { status: 401 }),
    ).handle(new Request(`${baseUrl}item`));
    const failing = createBdpHandler({
      baseUrl,
      openapi: "{}",
      revisionModel: "versioned",
      idModel: "permanent",
      service: {
        get: () => Promise.reject(new AppError("internal", "store closed")),
      },
      reportFault: () => undefined,
    });
    const fault = await failing(new Request(`${baseUrl}item`));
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
    const server = createNodeServer({
      baseUrl: "http://127.0.0.1/",
      handle: () => Promise.reject(new AppError("internal", "unreachable")),
      reportFault: () => undefined,
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    try {
      const address = server.address();
      const port =
        typeof address === "object" && address !== null ? address.port : 0;
      expect(port).toBeGreaterThan(0);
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
    } finally {
      await new Promise((done) => server.close(done));
    }
  });

  it("allows every request header the server reads and exposes every response header it sets", () => {
    const allowed = new Set(
      [...CORS_REQUEST_HEADERS, ...SAFELISTED_REQUEST_HEADERS].map((name) =>
        name.toLowerCase(),
      ),
    );
    const read = headerNames(/headers\s*\.\s*(?:get|has)\(\s*"([^"]+)"/g);
    const unlisted = [...read].filter(([name]) => !allowed.has(name));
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
