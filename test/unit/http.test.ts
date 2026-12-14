import { describe, expect, it, vi } from "vitest";

import { jsonValueSchema } from "../../src/contracts.ts";
import { AppError, UpstreamError } from "../../src/errors.ts";
import { openBdpHandler } from "../../src/http/handler.ts";
import { ok } from "../../src/result.ts";
import type { BdpStore } from "../../src/store.ts";
import { bodyOf, expectProblem } from "./conformance-wire.ts";
import { SCOPE_URL, serve } from "./http-fixture.ts";

// What only a stubbed store can show: the context a write hands the store,
// faults it raises, and when the handler calls it at all. Every observable
// wire behavior is a case of the shared conformance suite.
const minted = "minted-cause";
const resource = {
  id: { id: "item", rev: "r1" },
  type: "note",
  body: {},
} as const;
const committed = {
  kind: "committed",
  ref: resource.id,
  transaction: "tx-1",
} as const;

function stubStore() {
  return {
    get: vi.fn<BdpStore["get"]>().mockResolvedValue(ok(resource)),
    create: vi.fn<BdpStore["create"]>().mockResolvedValue(ok(committed)),
    put: vi.fn<BdpStore["put"]>().mockResolvedValue(ok(committed)),
  };
}

describe("the BDP handler over a stubbed store", () => {
  it("hands the store the caller's write context, or a minted cause it also answers with", async () => {
    const service = stubStore();
    const { send } = await serve({ service, mintCause: () => minted });
    await send("-/create", {
      method: "POST",
      headers: {
        "BDP-Cause": "caller-cause",
        "BDP-Provenance": '{"message":"seed"}',
        "BDP-Metadata": '{"process":"test"}',
        "Idempotency-Key": "replay",
      },
      body: '{"type":"note","body":{}}',
    });
    expect(service.create).toHaveBeenCalledWith(
      expect.objectContaining({
        context: {
          cause: "caller-cause",
          provenance: { message: "seed" },
          metadata: { process: "test" },
          idempotencyKey: "replay",
        },
      }),
    );
    const put = await send("item", {
      method: "PUT",
      body: '{"type":"note","body":{}}',
    });
    expect(put.headers.get("BDP-Cause")).toBe(minted);
    expect(service.put).toHaveBeenCalledWith(
      expect.objectContaining({ context: { cause: minted } }),
    );
  });

  it("runs authorization before dispatch", async () => {
    const service = stubStore();
    const { handle } = await serve({
      service,
      authorize: (request) =>
        request.headers.get("Authorization") === "Bearer approved" ?
          undefined
        : new Response(null, { status: 401 }),
    });
    const item = `${SCOPE_URL}item`;
    expect((await handle(new Request(item))).status).toBe(401);
    expect(service.get).not.toHaveBeenCalled();
    const headers = { Authorization: "Bearer approved" };
    expect((await handle(new Request(item, { headers }))).status).toBe(200);
    expect(service.get).toHaveBeenCalledTimes(1);
  });

  it("answers discovery and the capabilities document without credentials", async () => {
    const service = stubStore();
    const authorize = vi.fn(() => new Response(null, { status: 401 }));
    const { handle } = await serve({ service, authorize });
    for (const method of ["GET", "HEAD"])
      for (const path of ["", "sys/capabilities"])
        expect({
          method,
          path,
          status: (await handle(new Request(`${SCOPE_URL}${path}`, { method })))
            .status,
        }).toStrictEqual({ method, path, status: 200 });
    expect(authorize).not.toHaveBeenCalled();
    // Only those two reads are open: a write to either path, and every other
    // read, is authorized first.
    for (const [path, method] of [
      ["sys/capabilities", "PUT"],
      ["", "POST"],
      ["sys/changes", "GET"],
      ["item", "GET"],
    ] as const)
      expect({
        path,
        method,
        status: (await handle(new Request(`${SCOPE_URL}${path}`, { method })))
          .status,
      }).toStrictEqual({ path, method, status: 401 });
    expect(authorize).toHaveBeenCalledTimes(4);
  });

  it("reports each server fault with its cause, answers 502 only for a failed upstream, and reports no refusal", async () => {
    const service = stubStore();
    const { send, faults } = await serve({ service });
    const outage = new UpstreamError("Nicia Brain API", "HTTP 503");
    const bug = new TypeError("handler bug");
    const invariant = new AppError("internal", "stored state is inconsistent");
    service.get
      .mockRejectedValueOnce(outage)
      .mockRejectedValueOnce(bug)
      .mockRejectedValueOnce(invariant);
    for (const status of [502, 500, 500]) {
      const response = await send("item", { headers: { "BDP-Cause": "c-1" } });
      expect(response.headers.get("BDP-Cause")).toBe("c-1");
      expect(await bodyOf(response, jsonValueSchema)).toMatchObject({
        type: "about:blank",
        status,
      });
    }
    await expectProblem(await send("item", { method: "POST" }), {
      status: 405,
      code: "capability-not-supported",
    });
    expect(faults).toStrictEqual([
      { error: outage, cause: "c-1" },
      { error: bug, cause: "c-1" },
      { error: invariant, cause: "c-1" },
    ]);
  });
});

describe("opening a BDP handler", () => {
  it("stores the scope's intrinsics once before it returns, and reads them back from the store", async () => {
    const configureIntrinsics = vi
      .fn<NonNullable<BdpStore["configureIntrinsics"]>>()
      .mockResolvedValue(undefined);
    const service = { ...stubStore(), configureIntrinsics };
    const { send } = await serve({ service });
    expect(configureIntrinsics).toHaveBeenCalledTimes(1);
    const [descriptors] = configureIntrinsics.mock.calls[0] ?? [];
    expect(descriptors?.capabilities.id.id).toBe("sys/capabilities");
    expect((await send("sys/capabilities")).status).toBe(200);
    expect(service.get).toHaveBeenCalledWith({ id: "sys/capabilities" });
    expect(configureIntrinsics).toHaveBeenCalledTimes(1);
  });

  it("rejects when the store refuses its intrinsics, so no handler serves an unready scope", async () => {
    const failure = new AppError("internal", "intrinsic storage failed");
    const configureIntrinsics = vi
      .fn<NonNullable<BdpStore["configureIntrinsics"]>>()
      .mockRejectedValue(failure);
    await expect(
      openBdpHandler({
        service: { ...stubStore(), configureIntrinsics },
        baseUrl: SCOPE_URL,
        openapi: "{}",
      }),
    ).rejects.toBe(failure);
  });
});
