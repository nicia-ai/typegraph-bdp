import { describe, expect, it, vi } from "vitest";

import {
  type ChangeEvent,
  changeEventSchema,
  defaultPageLimit,
} from "../../src/contracts.ts";
import { err, ok } from "../../src/result.ts";
import type { BdpStore, ChangeRequest } from "../../src/store.ts";
import { expectProblem, linesOf } from "./conformance-wire.ts";
import { serve } from "./http-fixture.ts";

// What only a stubbed log can show: how the handler batches a long change
// read, fixes its head, and ends a body whose later batch fails. The shared
// conformance suite covers the read's wire contract.
const resource = { id: { id: "item" }, type: "note", body: {} } as const;

const eventAt = (ordinal: number): ChangeEvent =>
  changeEventSchema.parse({
    kind: "created",
    ordinal,
    at: "2026-12-14T00:00:00Z",
    transaction: `tx-${String(ordinal)}`,
    subject: { id: "item", rev: `r${String(ordinal)}` },
    subjectType: "note",
    representation: resource,
  });

// A log of `length` events that grows by one after every read, so a read
// that does not hold its first head would deliver the later commits.
function growingLog(length: number) {
  const log = Array.from({ length }, (_, index) => eventAt(index + 1));
  const changes = vi.fn<BdpStore["changes"]>(
    ({ after, limit, through }: ChangeRequest) => {
      const head = through ?? log.length;
      const items = log.filter(
        ({ ordinal }) => ordinal > after && ordinal <= head,
      );
      log.push(eventAt(log.length + 1));
      return Promise.resolve(ok({ items: items.slice(0, limit), head }));
    },
  );
  return { changes, get: vi.fn<BdpStore["get"]>() };
}

const ordinalsOf = async (response: Response) =>
  (await linesOf(response, changeEventSchema)).map(({ ordinal }) => ordinal);

const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, index) => from + index);

describe("the change log over a stubbed store", () => {
  it("reads in page-sized batches through the head its first batch observed", async () => {
    const length = 2 * defaultPageLimit + 3;
    const service = growingLog(length);
    const { send } = await serve({ service });
    expect(await ordinalsOf(await send("-/changes?after=1"))).toStrictEqual(
      range(2, length),
    );
    expect(
      service.changes.mock.calls.map(([request]) => request),
    ).toStrictEqual([
      { after: 1, limit: defaultPageLimit },
      { after: defaultPageLimit + 1, limit: defaultPageLimit, through: length },
      {
        after: 2 * defaultPageLimit + 1,
        limit: defaultPageLimit,
        through: length,
      },
    ]);
  });

  it("stops after the requested number of events, across batches", async () => {
    const service = growingLog(2 * defaultPageLimit);
    const { send } = await serve({ service });
    const limit = defaultPageLimit + 2;
    expect(
      await ordinalsOf(await send(`-/changes?limit=${String(limit)}`)),
    ).toStrictEqual(range(1, limit));
    expect(service.changes.mock.calls.at(-1)?.[0]).toMatchObject({ limit: 2 });
  });

  it("refuses a first batch the store refuses, and aborts the body when a later one fails", async () => {
    const service = growingLog(defaultPageLimit + 1);
    const { send, faults } = await serve({ service });
    service.changes.mockResolvedValueOnce(
      err({ code: "cursor-expired", detail: "retention passed" }),
    );
    await expectProblem(await send("-/changes"), {
      status: 410,
      code: "cursor-expired",
    });
    service.changes
      .mockImplementationOnce(() =>
        Promise.resolve(
          ok({
            items: range(1, defaultPageLimit).map(eventAt),
            head: defaultPageLimit + 1,
          }),
        ),
      )
      .mockResolvedValueOnce(
        err({ code: "cursor-expired", detail: "retention passed mid-read" }),
      );
    const response = await send("-/changes");
    expect(response.status).toBe(200);
    await expect(response.text()).rejects.toThrow(
      "The change log failed mid-read",
    );
    expect(faults).toMatchObject([
      { error: { kind: "internal", cause: { code: "cursor-expired" } } },
    ]);
  });
});
