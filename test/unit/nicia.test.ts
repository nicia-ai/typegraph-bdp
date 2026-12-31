import { describe, expect, it, vi } from "vitest";

import { openNiciaStore } from "../../src/adapters/nicia.ts";
import { resourceIdSchema } from "../../src/contracts.ts";
import { NUMBER_PRECISION_ERROR } from "../../src/parsing.ts";
import { expectProblem, serve } from "./http-fixture.ts";
import {
  brainKey,
  brainUrl,
  id,
  identityReply,
  options,
  pointUrl,
  policy,
  timestamp,
} from "./nicia-fixture.ts";

// A Brain that first confirms its identity, as every open asks.
const brainFetch = () =>
  vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(identityReply());
// Every Brain read is an authenticated JSON GET that refuses redirects.
const brainRead = {
  method: "GET",
  headers: { accept: "application/json", authorization: `Bearer ${brainKey}` },
  redirect: "error",
} as const;

describe("the Nicia Brain adapter", () => {
  it("offers every mandatory intrinsic and Core's writes, and nothing that keeps history", async () => {
    const store = await openNiciaStore({ ...options, fetch: brainFetch() });
    expect(store.capabilities).toStrictEqual({
      scope: {
        storageClasses: ["durable"],
        revisionModel: "unversioned",
        idModel: "reusable",
        adHoc: false,
        provenance: false,
      },
      intrinsics: {
        show: { expand: true },
        list: { maxResultSize: 2000 },
        types: {},
        operations: {},
        call: {},
      },
    });
    const { send } = serve({ store });
    for (const path of ["-/changes", "-/export", `${id}/-/revisions`])
      await expectProblem(await send(path), {
        status: 501,
        code: "capability-not-supported",
      });
  });

  it("reads the corrected policy and obtains a new Brain receipt on every read", async () => {
    const first = policy("Maximum discount is 10%.", 1);
    const second = policy("Maximum discount is 8%.", 2);
    const fetch = brainFetch()
      .mockResolvedValueOnce(Response.json({ data: first }))
      .mockResolvedValueOnce(Response.json({ data: second }));
    const store = await openNiciaStore({ ...options, fetch });

    expect(await store.get({ id })).toMatchObject({
      ok: true,
      value: {
        id: { id },
        body: { fields: { body: "Maximum discount is 10%." } },
        metadata: { nicia: { receipt: "read-1" } },
      },
    });
    expect(await store.get({ id })).toStrictEqual({
      ok: true,
      value: {
        id: { id },
        type: "Record",
        authority: "urn:nicia:brain:1.0.0",
        body: {
          kind: "rule",
          label: "Discount policy",
          fields: second.record.fields,
          evidence: second.record.evidence,
          validity: second.record.validity,
          confirmed: false,
          release: { number: 1 },
          updatedAt: timestamp,
        },
        metadata: {
          nicia: { receipt: "read-2", staged: 1, warnings: second.warnings },
        },
      },
    });
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(fetch).toHaveBeenLastCalledWith(
      new URL(pointUrl),
      expect.objectContaining({ ...brainRead, cache: "no-store" }),
    );
  });

  it("opens only once the Brain address resolves to the configured immutable ID", async () => {
    const fetch = brainFetch();
    await expect(openNiciaStore({ ...options, fetch })).resolves.toBeDefined();
    expect(fetch).toHaveBeenLastCalledWith(
      new URL(brainUrl),
      expect.objectContaining(brainRead),
    );
    for (const reply of [
      identityReply("replacement-brain-id"),
      Response.json({ message: "Brain not found" }, { status: 404 }),
      new Response("{broken", { status: 200 }),
    ]) {
      const replaced = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValueOnce(reply);
      await expect(
        openNiciaStore({ ...options, fetch: replaced }),
      ).rejects.toMatchObject({ kind: "upstream" });
      expect(replaced).toHaveBeenCalledTimes(1);
    }
  });

  it("gives hidden and missing records the same answer without relaying upstream error content", async () => {
    const fetch = brainFetch()
      .mockResolvedValueOnce(
        Response.json({ message: "Brain not found" }, { status: 404 }),
      )
      .mockResolvedValueOnce(
        Response.json({ message: "Record not found" }, { status: 404 }),
      );
    const store = await openNiciaStore({ ...options, fetch });
    const unavailable = { ok: false, error: { code: "resource-not-found" } };
    await expect(store.get({ id })).resolves.toEqual(unavailable);
    await expect(store.get({ id })).resolves.toEqual(unavailable);
    await expect(
      store.get({ id: resourceIdSchema.parse("rule/discount-policy") }),
    ).resolves.toEqual(unavailable);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("refuses a pinned read at its unversioned scope without another Brain read", async () => {
    const fetch = brainFetch();
    const { send } = serve({
      store: await openNiciaStore({ ...options, fetch }),
    });
    await expectProblem(await send(`${id}?revision=read-1`), {
      status: 400,
      code: "invalid-parameter",
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([401, 403, 409, 429, 503])(
    "treats upstream HTTP %i as a dependency fault",
    async (status) => {
      const fetch = brainFetch().mockResolvedValueOnce(
        Response.json({ message: brainKey }, { status }),
      );
      const store = await openNiciaStore({ ...options, fetch });
      const read = store.get({ id });
      await expect(read).rejects.toMatchObject({ kind: "upstream" });
      await expect(read).rejects.not.toThrow(brainKey);
    },
  );

  it("fails closed on malformed, mismatched, unreceipted, or management-only read payloads", async () => {
    const payload = policy("Maximum discount is 10%.", 1);
    const responses = [
      new Response("{broken", { status: 200 }),
      Response.json({
        data: { ...payload, record: { ...payload.record, id: "other-record" } },
      }),
      Response.json({ data: { ...payload, receipt: "" } }),
      Response.json({
        data: {
          ...payload,
          record: {
            ...payload.record,
            release: { number: 1, from: "hidden-publisher" },
          },
        },
      }),
      Response.json(payload),
    ];
    for (const response of responses) {
      const fetch = brainFetch().mockResolvedValueOnce(response);
      const store = await openNiciaStore({ ...options, fetch });
      await expect(store.get({ id })).rejects.toMatchObject({
        kind: "upstream",
      });
    }
  });

  it("names an unrepresentable upstream number instead of rounding it", async () => {
    const payload = JSON.stringify({ data: policy("Exact amounts.", 1) });
    const fetch = brainFetch().mockResolvedValueOnce(
      new Response(
        payload.replace('"threshold":100', '"threshold":12345678901234567890'),
      ),
    );
    const store = await openNiciaStore({ ...options, fetch });
    const read = store.get({ id });
    await expect(read).rejects.toMatchObject({ kind: "upstream" });
    await expect(read).rejects.toThrow(NUMBER_PRECISION_ERROR);
  });

  it.each([
    { apiOrigin: "http://public.example.test" },
    { apiOrigin: "https://user:pass@api.example.test" },
    { apiOrigin: "https://api.example.test/api" },
    { brain: ".." },
    { brainId: "" },
    { brainKey: "nsk_management" },
  ])(
    "rejects invalid configuration %o before sending a request",
    async (overrides) => {
      const fetch = vi.fn<typeof globalThis.fetch>();
      await expect(
        openNiciaStore({ ...options, ...overrides, fetch }),
      ).rejects.toThrow(
        "Nicia requires a secure API origin, a Brain address, an immutable Brain ID, and an nbk_ Brain key.",
      );
      expect(fetch).not.toHaveBeenCalled();
    },
  );
});
