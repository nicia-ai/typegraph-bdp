import { describe, expect, it, vi } from "vitest";

import { jsonValueSchema } from "../../src/contracts.ts";
import { AppError, type FaultReport, UpstreamError } from "../../src/errors.ts";
import { createBdpHandler } from "../../src/http/handler.ts";
import { err, ok } from "../../src/result.ts";
import type { BdpStore } from "../../src/store.ts";
import { bodyOf, expectProblem as checkFault } from "./conformance-wire.ts";

const baseUrl = "https://example.test/brain/demo/";
const document =
  '{"openapi":"3.1.1","info":{"title":"BDP Core","version":"0.2.3"},"paths":{}}';
const cause = "minted-cause";
const resource = {
  id: { id: "folder/-/example:one", rev: "r1" },
  type: "issue/task",
  body: { title: "Check the wire" },
} as const;
const pinned = { value: resource.id, transaction: "tx-1" };
const patchBody = '[{"op":"replace","path":"/body/title","value":"Changed"}]';

function makeService() {
  return {
    get: vi.fn<BdpStore["get"]>().mockResolvedValue(ok(resource)),
    list: vi
      .fn<BdpStore["list"]>()
      .mockResolvedValue(ok({ items: [resource], head: true })),
    pull: vi
      .fn<BdpStore["pull"]>()
      .mockResolvedValue(ok({ items: [], cursor: "changes-0", head: true })),
    revisions: vi
      .fn<BdpStore["revisions"]>()
      .mockResolvedValue(ok({ items: [resource], head: true })),
    create: vi.fn<BdpStore["create"]>().mockResolvedValue(ok(pinned)),
    put: vi.fn<BdpStore["put"]>().mockResolvedValue(ok(pinned)),
    patch: vi.fn<BdpStore["patch"]>().mockResolvedValue(ok(pinned)),
    delete: vi.fn<BdpStore["delete"]>().mockResolvedValue(
      ok({
        value: { rev: "r2", cascaded: [], dryRun: false },
        transaction: "tx-2",
      }),
    ),
  };
}

const json = (response: Response): Promise<unknown> =>
  bodyOf(response, jsonValueSchema);

function setup() {
  const service = makeService();
  const faults: FaultReport[] = [];
  const handle = createBdpHandler({
    service,
    baseUrl,
    openapi: document,
    mintCause: () => cause,
    reportFault: (report) => faults.push(report),
  });
  return {
    service,
    faults,
    send: (path: string, init?: RequestInit) =>
      handle(new Request(new URL(path, baseUrl), init)),
  };
}

describe("BDP HTTP wire", () => {
  it("serves the pinned discovery, intrinsic capabilities, and exact catalog bytes below the scope base", async () => {
    const { send } = setup();
    const root = await send("");
    expect(root.status).toBe(200);
    expect(root.headers.get("BDP-Cause")).toBe(cause);
    expect(root.headers.get("link")).toContain(
      `<${baseUrl}sys/changes>; rel="tag:bdp.dev,2026:rel/changes"`,
    );
    await expect(json(root)).resolves.toStrictEqual({
      version: "0.2.3",
      revision: "38eedfb480ca6268894c121dc9281f521091e6f8",
      scope: baseUrl,
      base: baseUrl,
      links: {
        serviceMeta: `${baseUrl}sys/capabilities`,
        serviceDesc: `${baseUrl}bdp/openapi`,
        changes: `${baseUrl}sys/changes`,
      },
    });
    const capabilities = await send("sys/capabilities");
    expect(capabilities.headers.get("etag")).toMatch(/^"[a-f0-9]{64}"$/u);
    await expect(json(capabilities)).resolves.toMatchObject({
      id: { id: "sys/capabilities" },
      type: "capabilities",
      storageClass: "intrinsic",
      body: {
        core: {
          list: { conditions: ["compare", "has", "missing", "isType"] },
          pull: { jsonl: false, sse: false, filter: false, selector: false },
        },
        scope: {
          idModel: "permanent",
          revisionModel: "versioned",
          storageClasses: ["durable"],
        },
      },
    });
    expect(await (await send("bdp/openapi")).text()).toBe(document);
    expect((await send("/brain/demo-extra")).status).toBe(404);
  });

  it("separates escaped resource segments from the last raw action fence", async () => {
    const { send, service } = setup();
    const get = await send("folder/%2D/example:one?revision=r1");
    expect(get.headers.get("etag")).toBe('"r1"');
    await expect(json(get)).resolves.toStrictEqual(resource);
    expect(service.get).toHaveBeenCalledWith({
      id: "folder/-/example:one",
      revision: "r1",
    });
    expect(
      (await send("folder/%2D/example:one/-/revisions?limit=1")).status,
    ).toBe(200);
    expect(service.revisions).toHaveBeenCalledWith({
      id: "folder/-/example:one",
      limit: 1,
    });
    expect((await send("folder/-/example:one")).status).toBe(404);
    expect((await send("folder/%2D/example:one/-/unknown")).status).toBe(404);
  });

  it("returns a pinned create ref, canonical Location, and the write transaction", async () => {
    const { send, service } = setup();
    const payload = {
      type: "issue/task",
      body: { title: "Check the wire" },
      requestedId: { kind: "exact", value: "folder/%2D/example:one" },
    };
    const response = await send("-/create", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "BDP-Cause": "caller-cause",
        "BDP-Provenance": '{"message":"seed"}',
        "BDP-Metadata": '{"process":"test"}',
        "Idempotency-Key": "replay",
      },
      body: JSON.stringify(payload),
    });
    expect(response.status).toBe(201);
    expect(response.headers.get("location")).toBe(
      `${baseUrl}folder/%2D/example%3Aone`,
    );
    expect(response.headers.get("etag")).toBe('"r1"');
    expect(response.headers.get("BDP-Cause")).toBe("caller-cause");
    expect(response.headers.get("BDP-Transaction")).toBe("tx-1");
    await expect(json(response)).resolves.toStrictEqual(resource.id);
    expect(service.create).toHaveBeenCalledWith({
      resource: { type: payload.type, body: payload.body },
      requestedId: { kind: "exact", value: resource.id.id },
      context: {
        cause: "caller-cause",
        provenance: { message: "seed" },
        metadata: { process: "test" },
        idempotencyKey: "replay",
      },
    });
    const bare = await send("-/create", {
      method: "POST",
      body: JSON.stringify({
        ...payload,
        requestedId: { kind: "exact", value: "folder/-/bare" },
      }),
    });
    await checkFault(bare, { status: 400, code: "invalid-parameter" });
    expect(service.create).toHaveBeenCalledTimes(1);
  });

  it("refuses unknown and service-managed members on the closed create envelope", async () => {
    const { send, service } = setup();
    for (const body of [
      '{"type":"issue","body":{},"__proto__":{"polluted":true}}',
      '{"type":"issue","body":{},"id":{"id":"owned"}}',
    ]) {
      await checkFault(
        await send("-/create", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body,
        }),
        { status: 400, code: "invalid-parameter" },
      );
    }
    expect(service.create).not.toHaveBeenCalled();
  });

  it("applies quoted guards and ignores service-managed put fields", async () => {
    const { send, service } = setup();
    const stateGuard = [
      {
        kind: "compare",
        field: ["body", "title"],
        op: "eq",
        value: "Check the wire",
      },
    ];
    const precondition = encodeURIComponent(JSON.stringify(stateGuard));
    const response = await send(
      `folder/%2D/example:one?precondition=${precondition}`,
      {
        method: "PUT",
        headers: { "If-Match": '"r0"', "Content-Type": "application/json" },
        body: JSON.stringify({ ...resource, retired: true }),
      },
    );
    expect(response.status).toBe(200);
    expect(service.put).toHaveBeenCalledWith({
      id: resource.id.id,
      resource: { type: resource.type, body: resource.body },
      guards: {
        expect: { kind: "revision", revision: "r0" },
        precondition: stateGuard,
      },
      context: { cause },
    });
    service.put.mockResolvedValueOnce(err({ code: "identity-taken" }));
    await checkFault(
      await send("folder/%2D/example:one", {
        method: "PUT",
        headers: { "If-None-Match": "*" },
        body: JSON.stringify(resource),
      }),
      { status: 409, code: "identity-taken" },
    );
    service.patch.mockResolvedValueOnce(err({ code: "revision-mismatch" }));
    await checkFault(
      await send("folder/%2D/example:one", {
        method: "PATCH",
        headers: {
          "If-Match": '"stale"',
          "Content-Type": "application/json-patch+json",
        },
        body: patchBody,
      }),
      { status: 412, code: "revision-mismatch" },
    );
  });

  it("refuses the wrong or missing PATCH media type and invalid write guards before mutation", async () => {
    const { send, service } = setup();
    for (const mediaType of [undefined, "application/merge-patch+json"]) {
      const bytes = new TextEncoder().encode(patchBody);
      const response = await send("item", {
        method: "PATCH",
        body: bytes,
        ...(mediaType === undefined ?
          {}
        : { headers: { "Content-Type": mediaType } }),
      });
      await checkFault(response, { status: 415, code: "invalid-parameter" });
    }
    await checkFault(
      await send("item", {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json-patch+json",
          "If-None-Match": "*",
        },
        body: patchBody,
      }),
      { status: 400, code: "malformed-request" },
    );
    await checkFault(
      await send("item", {
        method: "PATCH",
        headers: { "Content-Type": "application/json-patch+json" },
        body: "{}",
      }),
      { status: 400, code: "malformed-request" },
    );
    expect(service.patch).not.toHaveBeenCalled();
  });

  it("returns delete results with a tombstone ETag only for a committed or replayed delete", async () => {
    const { send, service } = setup();
    service.delete.mockResolvedValueOnce(
      ok({ value: { cascaded: [], dryRun: true } }),
    );
    const preview = await send("item?dryRun=true", { method: "DELETE" });
    expect(preview.headers.get("etag")).toBeNull();
    expect(preview.headers.get("BDP-Transaction")).toBeNull();
    await expect(json(preview)).resolves.toStrictEqual({
      cascaded: [],
      dryRun: true,
    });
    const result = await send("item", { method: "DELETE" });
    expect(result.headers.get("etag")).toBe('"r2"');
    await expect(json(result)).resolves.toStrictEqual({
      rev: "r2",
      cascaded: [],
      dryRun: false,
    });
  });

  it("honors page controls and rejects pull selectors and transports it declines in discovery", async () => {
    const { send, service } = setup();
    const where = [{ kind: "has", field: ["body", "title"] }];
    expect(
      (
        await send(
          `-/list?after=next&limit=1&where=${encodeURIComponent(JSON.stringify(where))}`,
          {
            headers: { format: "page" },
          },
        )
      ).status,
    ).toBe(200);
    expect(service.list).toHaveBeenCalledWith({
      after: "next",
      limit: 1,
      where,
    });
    await checkFault(await send("-/list?from=2"), {
      status: 400,
      code: "invalid-parameter",
    });
    await checkFault(await send("-/list?limit=201"), {
      status: 400,
      code: "limit-exceeded",
    });
    await checkFault(await send("item/-/revisions?format=jsonl"), {
      status: 400,
      code: "invalid-parameter",
    });
    await checkFault(await send("sys/changes?from=0&include=/type"), {
      status: 400,
      code: "invalid-parameter",
    });
    const pull = await send("sys/changes?from=0&limit=2");
    await expect(json(pull)).resolves.toStrictEqual({
      items: [],
      head: true,
      cursor: "changes-0",
    });
    expect(service.pull).toHaveBeenCalledWith({ from: 0, limit: 2 });
    await checkFault(await send("sys/changes?from=0&after=next"), {
      status: 400,
      code: "malformed-request",
    });
    await checkFault(
      await send("sys/changes", { headers: { format: "sse" } }),
      { status: 400, code: "invalid-parameter" },
    );
  });

  it("offers only point reads for an unversioned read-only service and runs authorization before dispatch", async () => {
    const get = vi.fn<BdpStore["get"]>().mockResolvedValue(
      ok({
        id: { id: "item" },
        type: "issue",
        body: {},
      }),
    );
    const handle = createBdpHandler({
      baseUrl,
      openapi: document,
      revisionModel: "unversioned",
      idModel: "reusable",
      service: { get },
      authorize: (request) =>
        request.headers.get("Authorization") === "Bearer approved" ?
          undefined
        : new Response(null, { status: 401 }),
    });
    const rejected = await handle(new Request(`${baseUrl}item`));
    expect(rejected.status).toBe(401);
    expect(get).not.toHaveBeenCalled();
    const headers = { Authorization: "Bearer approved" };
    const read = await handle(new Request(`${baseUrl}item`, { headers }));
    expect(read.status).toBe(200);
    expect(read.headers.get("etag")).toBeNull();
    const capabilities = await handle(
      new Request(`${baseUrl}sys/capabilities`, { headers }),
    );
    await expect(json(capabilities)).resolves.toStrictEqual({
      id: { id: "sys/capabilities" },
      type: "capabilities",
      storageClass: "intrinsic",
      body: {
        core: { get: { selector: true } },
        scope: {
          revisionModel: "unversioned",
          idModel: "reusable",
          storageClasses: ["durable"],
        },
      },
    });
    await checkFault(
      await handle(new Request(`${baseUrl}item`, { headers, method: "PUT" })),
      {
        status: 405,
        code: "capability-not-supported",
      },
    );
    await checkFault(
      await handle(new Request(`${baseUrl}item?revision=r1`, { headers })),
      {
        status: 400,
        code: "invalid-parameter",
      },
    );
    expect(get).toHaveBeenCalledTimes(1);
  });
});

describe("BDP HTTP faults and method edges", () => {
  it("reports each server fault with its cause and answers 502 only for a failed upstream", async () => {
    const { send, service, faults } = setup();
    const outage = new UpstreamError("Nicia Brain API", "HTTP 503");
    const bug = new TypeError("handler bug");
    const invariant = new AppError("conflict", "stored state is inconsistent");
    service.get
      .mockRejectedValueOnce(outage)
      .mockRejectedValueOnce(bug)
      .mockRejectedValueOnce(invariant);

    const statuses = [];
    for (const expected of [502, 500, 500]) {
      const response = await send("item", { headers: { "BDP-Cause": "c-1" } });
      statuses.push(response.status);
      expect(response.headers.get("BDP-Cause")).toBe("c-1");
      await expect(json(response)).resolves.toMatchObject({
        type: "about:blank",
        status: expected,
      });
    }
    expect(statuses).toEqual([502, 500, 500]);
    expect(faults).toEqual([
      { error: outage, cause: "c-1" },
      { error: bug, cause: "c-1" },
      { error: invariant, cause: "c-1" },
    ]);
  });

  it("does not report expected protocol refusals as faults", async () => {
    const { send, faults } = setup();
    await checkFault(await send("item", { method: "POST" }), {
      status: 405,
      code: "capability-not-supported",
    });
    expect(faults).toEqual([]);
  });

  it("answers HEAD like GET without a body on every readable path", async () => {
    const { send, service } = setup();
    for (const path of [
      "",
      "bdp/openapi",
      "item",
      "-/list",
      "item/-/revisions",
    ]) {
      const head = await send(path, { method: "HEAD" });
      const get = await send(path);
      const summary = (response: Response) => ({
        path,
        status: response.status,
        etag: response.headers.get("etag"),
        contentType: response.headers.get("content-type"),
      });
      expect(summary(head)).toEqual({ ...summary(get), status: 200 });
      expect({ path, body: head.body }).toEqual({ path, body: null });
    }
    expect(service.get).toHaveBeenCalledTimes(2);
    expect(service.list).toHaveBeenCalledTimes(2);
    expect(service.revisions).toHaveBeenCalledTimes(2);
    const refused = await send("-/create", { method: "HEAD" });
    expect(refused.status).toBe(405);
    expect(refused.body).toBeNull();
  });

  it("serves a point read when the client names the page format header", async () => {
    const { send, service } = setup();
    const response = await send("item", { headers: { format: "page" } });
    expect(response.status).toBe(200);
    expect(response.headers.get("etag")).toBe('"r1"');
    expect(service.pull).not.toHaveBeenCalled();
    await checkFault(await send("item", { headers: { format: "jsonl" } }), {
      status: 405,
      code: "channel-not-pullable",
    });
    await checkFault(await send("item?limit=1"), {
      status: 405,
      code: "channel-not-pullable",
    });
  });

  it("names the expected object when write metadata is not one", async () => {
    const { send, service } = setup();
    for (const metadata of ['"x"', "[]", "null", "3"]) {
      const response = await send("item", {
        method: "PUT",
        body: `{"type":"note","body":{},"metadata":${metadata}}`,
      });
      await checkFault(response.clone(), {
        status: 400,
        code: "validation-failed",
      });
      await expect(json(response)).resolves.toMatchObject({
        detail: "metadata: Invalid input: expected object",
      });
    }
    await checkFault(
      await send("item", {
        method: "PUT",
        headers: { "BDP-Metadata": "[1]" },
        body: '{"type":"note","body":{}}',
      }),
      { status: 400, code: "invalid-parameter" },
    );
    expect(service.put).not.toHaveBeenCalled();
  });

  it("refuses contradictory revision guards and replay keys on targeted writes", async () => {
    const { send, service } = setup();
    await checkFault(
      await send("item", {
        method: "PUT",
        headers: { "If-Match": '"r1"', "If-None-Match": "*" },
        body: '{"type":"note","body":{}}',
      }),
      { status: 400, code: "invalid-parameter" },
    );
    for (const method of ["PUT", "PATCH", "DELETE"]) {
      await checkFault(
        await send("item", {
          method,
          headers: { "Idempotency-Key": "k" },
        }),
        { status: 400, code: "malformed-request" },
      );
    }
    expect(service.put).not.toHaveBeenCalled();
    expect(service.patch).not.toHaveBeenCalled();
    expect(service.delete).not.toHaveBeenCalled();
    await send("item?dryRun=true", { method: "DELETE" });
    expect(service.delete).toHaveBeenLastCalledWith({
      id: "item",
      guards: {},
      context: { cause },
      mode: "dry-run",
    });
  });
});
