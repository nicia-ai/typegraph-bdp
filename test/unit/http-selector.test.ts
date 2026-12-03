import { describe, expect, it, vi } from "vitest";

import { jsonValueSchema } from "../../src/contracts.ts";
import { createBdpHandler } from "../../src/http/handler.ts";
import { ok } from "../../src/result.ts";
import type { BdpStore } from "../../src/store.ts";
import {
  bodyOf,
  expectProblem,
  invalidParameter,
  query as queryParameter,
} from "./conformance-wire.ts";

const baseUrl = "https://example.test/scope/";
const resource = {
  id: { id: "item", rev: "r1" },
  type: "note",
  body: { title: "Check the wire", tags: ["a", "b"], draft: true },
  metadata: { owner: "me" },
} as const;

function setup() {
  const service = {
    get: vi.fn<BdpStore["get"]>().mockResolvedValue(ok(resource)),
    list: vi
      .fn<BdpStore["list"]>()
      .mockResolvedValue(ok({ items: [resource, resource], head: true })),
    revisions: vi
      .fn<BdpStore["revisions"]>()
      .mockResolvedValue(ok({ items: [resource], head: true })),
  };
  const handle = createBdpHandler({ baseUrl, openapi: "{}", service });
  const send = (path: string, init?: RequestInit) =>
    handle(new Request(`${baseUrl}${path}`, init));
  return { service, send };
}

const body = (response: Response): Promise<unknown> =>
  bodyOf(response, jsonValueSchema);
const select = (selector: unknown): string =>
  queryParameter("select", selector);

describe("BDP HTTP selectors", () => {
  it("advertises selectors on get, list and revisions but not on pull", async () => {
    const { send } = setup();
    const capabilities = await body(await send("sys/capabilities"));
    expect(capabilities).toMatchObject({
      body: {
        core: {
          get: { selector: true },
          list: { selector: true },
          revisions: { selector: true },
        },
      },
    });
  });

  it("projects a point read through each query encoding and keeps its ETag", async () => {
    const { send, service } = setup();
    const expected = {
      id: resource.id,
      type: "note",
      body: { title: "Check the wire" },
    };
    for (const query of [
      "include=/body/title",
      "include=body/title",
      "include=/body&omit=/body/tags,/body/draft",
      select({ include: ["/body/title"] }),
      select({ include: ["/body"], omit: ["/body/tags", "/body/draft"] }),
    ]) {
      const response = await send(`item?${query}`);
      expect({ query, status: response.status }).toStrictEqual({
        query,
        status: 200,
      });
      expect(response.headers.get("etag")).toBe('"r1"');
      await expect(body(response)).resolves.toStrictEqual(expected);
    }
    expect(service.get).toHaveBeenLastCalledWith({ id: "item" });
    const pinned = await send("item?revision=r1&omit=/body,/metadata");
    await expect(body(pinned)).resolves.toStrictEqual({
      id: resource.id,
      type: "note",
    });
    expect(service.get).toHaveBeenLastCalledWith({
      id: "item",
      revision: "r1",
    });
  });

  it("projects every item of a list or history page without passing the selector to the store", async () => {
    const { send, service } = setup();
    const list = await body(await send("-/list?limit=2&include=/metadata"));
    expect(list).toStrictEqual({
      items: [
        { id: resource.id, type: "note", metadata: { owner: "me" } },
        { id: resource.id, type: "note", metadata: { owner: "me" } },
      ],
      head: true,
    });
    expect(service.list).toHaveBeenCalledWith({ limit: 2 });
    const history = await body(
      await send(`item/-/revisions?${select({ omit: ["/body/tags/0"] })}`),
    );
    expect(history).toStrictEqual({
      items: [
        {
          ...resource,
          body: { title: "Check the wire", tags: ["b"], draft: true },
        },
      ],
      head: true,
    });
    expect(service.revisions).toHaveBeenCalledWith({ id: "item" });
  });

  it("refuses malformed, mixed, empty and expanding selectors before reading", async () => {
    const { send, service } = setup();
    const cases = [
      "item?include=/body&select=%7B%7D",
      "item?include=",
      "item?omit=/body/~2",
      "item?expand=author",
      `item?${select({ expand: ["author"] })}`,
      `item?${select({ include: "/body" })}`,
      `item?${select({ pick: ["/body"] })}`,
      "item?select=not-json",
      "-/list?include=/body&expand=author",
      "item/-/revisions?omit=~",
    ];
    for (const path of cases) {
      await expectProblem(await send(path), invalidParameter, path);
    }
    expect(service.get).not.toHaveBeenCalled();
    expect(service.list).not.toHaveBeenCalled();
    expect(service.revisions).not.toHaveBeenCalled();
  });

  it("projects an intrinsic resource the scope computes itself", async () => {
    const { send } = setup();
    const projected = await body(
      await send("sys/capabilities?include=/storageClass"),
    );
    expect(projected).toMatchObject({
      id: { id: "sys/capabilities" },
      type: "capabilities",
      storageClass: "intrinsic",
    });
    expect(Object.keys(projected ?? {})).toStrictEqual([
      "type",
      "id",
      "storageClass",
    ]);
  });

  it("projects point reads on an unversioned read-only scope", async () => {
    const get = vi
      .fn<BdpStore["get"]>()
      .mockResolvedValue(ok({ ...resource, id: { id: "item" } }));
    const handle = createBdpHandler({
      baseUrl,
      openapi: "{}",
      revisionModel: "unversioned",
      idModel: "reusable",
      service: { get },
    });
    const capabilities = await body(
      await handle(new Request(`${baseUrl}sys/capabilities`)),
    );
    expect(capabilities).toMatchObject({
      body: { core: { get: { selector: true } } },
    });
    await expect(
      body(await handle(new Request(`${baseUrl}item?include=/body/draft`))),
    ).resolves.toStrictEqual({
      id: { id: "item" },
      type: "note",
      body: { draft: true },
    });
    await expectProblem(
      await handle(new Request(`${baseUrl}item?expand=author`)),
      invalidParameter,
    );
  });
});
