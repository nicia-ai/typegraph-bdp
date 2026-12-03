import { describe, expect, it, vi } from "vitest";

import { createNiciaRecordService } from "../../src/adapters/nicia.ts";
import { resourceIdSchema } from "../../src/contracts.ts";
import { NUMBER_PRECISION_ERROR } from "../../src/parsing.ts";
import {
  brainKey,
  id,
  options,
  pointUrl,
  policy,
  timestamp,
} from "./nicia-fixture.ts";

describe("the Nicia Brain adapter", () => {
  it("reads the corrected policy and obtains a new Brain receipt on every read", async () => {
    const first = policy("Maximum discount is 10%.", 1);
    const second = policy("Maximum discount is 8%.", 2);
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ data: first }))
      .mockResolvedValueOnce(Response.json({ data: second }));
    const service = createNiciaRecordService({ ...options, fetch });

    expect(await service.get({ id })).toMatchObject({
      ok: true,
      value: {
        id: { id },
        body: { fields: { body: "Maximum discount is 10%." } },
        metadata: { nicia: { receipt: "read-1" } },
      },
    });
    expect(await service.get({ id })).toStrictEqual({
      ok: true,
      value: {
        id: { id },
        type: "nicia/record",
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
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch).toHaveBeenLastCalledWith(
      new URL(pointUrl),
      expect.objectContaining({
        method: "GET",
        headers: {
          accept: "application/json",
          authorization: `Bearer ${brainKey}`,
        },
        redirect: "error",
        cache: "no-store",
      }),
    );
  });

  it("checks immutable Brain identity with the same scoped key at startup", async () => {
    const response = {
      brain: {
        id: "immutable-brain-id",
        generation: "immutable-generation",
        handle: options.brain,
        name: "Acme",
        schema: "nicia-base",
        mode: "reviewed",
        metadata: {},
        createdAt: timestamp,
      },
    };
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockImplementation(() =>
        Promise.resolve(Response.json({ data: response })),
      );
    const service = createNiciaRecordService({ ...options, fetch });
    await expect(
      service.verifyIdentity(response.brain.id),
    ).resolves.toBeUndefined();
    await expect(
      service.verifyIdentity("replacement-brain-id"),
    ).rejects.toMatchObject({ kind: "upstream" });
    expect(fetch).toHaveBeenLastCalledWith(
      new URL(`${options.apiOrigin}/v1/brains/tenant%3Aacme`),
      expect.objectContaining({
        method: "GET",
        headers: {
          accept: "application/json",
          authorization: `Bearer ${brainKey}`,
        },
        redirect: "error",
      }),
    );
  });

  it("gives hidden and missing records the same answer without relaying upstream error content", async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        Response.json({ message: "Brain not found" }, { status: 404 }),
      )
      .mockResolvedValueOnce(
        Response.json({ message: "Record not found" }, { status: 404 }),
      );
    const service = createNiciaRecordService({ ...options, fetch });
    const unavailable = { ok: false, error: { code: "resource-not-found" } };
    await expect(service.get({ id })).resolves.toEqual(unavailable);
    await expect(service.get({ id })).resolves.toEqual(unavailable);
    await expect(
      service.get({ id: resourceIdSchema.parse("rule/discount-policy") }),
    ).resolves.toEqual(unavailable);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("refuses a pinned lookup without performing another Brain read", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const service = createNiciaRecordService({ ...options, fetch });
    await expect(
      service.get({ id, revision: "read-1" }),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: "invalid-parameter" },
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([401, 403, 409, 429, 503])(
    "treats upstream HTTP %i as a dependency fault",
    async (status) => {
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValueOnce(
          Response.json({ message: brainKey }, { status }),
        );
      const service = createNiciaRecordService({ ...options, fetch });
      const read = service.get({ id });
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
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValueOnce(response);
      const service = createNiciaRecordService({ ...options, fetch });
      await expect(service.get({ id })).rejects.toMatchObject({
        kind: "upstream",
      });
    }
  });

  it("names an unrepresentable upstream number instead of rounding it", async () => {
    const payload = JSON.stringify({ data: policy("Exact amounts.", 1) });
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        new Response(
          payload.replace(
            '"threshold":100',
            '"threshold":12345678901234567890',
          ),
        ),
      );
    const service = createNiciaRecordService({ ...options, fetch });
    const read = service.get({ id });
    await expect(read).rejects.toMatchObject({ kind: "upstream" });
    await expect(read).rejects.toThrow(NUMBER_PRECISION_ERROR);
  });

  it.each([
    { apiOrigin: "http://public.example.test" },
    { apiOrigin: "https://user:pass@api.example.test" },
    { apiOrigin: "https://api.example.test/api" },
    { brain: ".." },
    { brainKey: "nsk_management" },
  ])(
    "rejects invalid configuration %o before sending a request",
    (overrides) => {
      const fetch = vi.fn<typeof globalThis.fetch>();
      expect(() =>
        createNiciaRecordService({ ...options, ...overrides, fetch }),
      ).toThrow(
        "Nicia requires a secure API origin, a Brain address, and an nbk_ Brain key.",
      );
      expect(fetch).not.toHaveBeenCalled();
    },
  );
});
