import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { TypeGraphStore } from "../../src/adapters/typegraph.ts";
import { defaultPageLimit } from "../../src/contracts.ts";
import {
  type ChangeEvent,
  changeEventSchema,
} from "../../src/contracts/transfer.ts";
import { AppError } from "../../src/errors.ts";
import type { ChangeLog } from "../../src/store.ts";
import { expectProblem, linesOf, serve } from "./http-fixture.ts";
import { storageEngines } from "./storage-engines.ts";

// What only a stubbed log can show: how the handler batches a long change
// read, fixes its head, and ends a body whose later batch fails.

let store: TypeGraphStore;
beforeAll(async () => {
  const [engine] = storageEngines;
  if (engine === undefined) throw new TypeError("No storage engine");
  store = await engine.open();
});
afterAll(() => store.close());

const eventAt = (ordinal: number): ChangeEvent =>
  changeEventSchema.parse({
    kind: "created",
    ordinal,
    at: "2026-12-20T00:00:00Z",
    transaction: `tx-${String(ordinal)}`,
    lastInTransaction: true,
    subject: { id: "item", rev: `r${String(ordinal)}` },
    subjectType: "note",
    representation: { id: { id: "item" }, type: "note", body: {} },
  });

// A log of `length` events that grows by one after every read, so a read
// that does not hold its first head would deliver the later commits.
function growingLog(length: number) {
  const log = Array.from({ length }, (_, index) => eventAt(index + 1));
  const read = vi.fn<ChangeLog["read"]>(({ after, limit, through }) => {
    const head = through ?? log.length;
    const items = log.filter(
      ({ ordinal }) => ordinal > after && ordinal <= head,
    );
    log.push(eventAt(log.length + 1));
    return Promise.resolve({ items: items.slice(0, limit), head });
  });
  const changes: ChangeLog = { read, next: () => Promise.resolve() };
  return { read, ...serve({ store: { ...store, changes } }) };
}

const ordinalsOf = async (response: Response) =>
  (await linesOf(response, changeEventSchema)).map(({ ordinal }) => ordinal);

const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, index) => from + index);

describe("the change log over a stubbed store", () => {
  it("reads in page-sized batches through the head its first batch observed", async () => {
    const length = 2 * defaultPageLimit + 3;
    const { read, send } = growingLog(length);
    expect(await ordinalsOf(await send("-/changes?after=1"))).toStrictEqual(
      range(2, length),
    );
    expect(read.mock.calls.map(([request]) => request)).toStrictEqual([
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
    const { read, send } = growingLog(2 * defaultPageLimit);
    const limit = defaultPageLimit + 2;
    expect(
      await ordinalsOf(await send(`-/changes?limit=${String(limit)}`)),
    ).toStrictEqual(range(1, limit));
    expect(read.mock.calls.at(-1)?.[0]).toMatchObject({ limit: 2 });
  });

  it("answers a first batch that fails as a fault, and aborts the body when a later one fails", async () => {
    const { read, send, faults } = growingLog(defaultPageLimit + 1);
    const failure = new AppError("internal", "The log went away");
    read.mockRejectedValueOnce(failure);
    const refused = await send("-/changes");
    expect(refused.status).toBe(500);
    read
      .mockResolvedValueOnce({
        items: range(1, defaultPageLimit).map(eventAt),
        head: defaultPageLimit + 1,
      })
      .mockRejectedValueOnce(failure);
    const response = await send("-/changes");
    expect(response.status).toBe(200);
    await expect(response.text()).rejects.toThrow("The log went away");
    expect(faults.map(({ error }) => error)).toStrictEqual([failure, failure]);
    expect(new Set(faults.map(({ cause }) => cause)).size).toBe(2);
  });

  it("refuses a resumption it cannot read before starting the stream", async () => {
    const { send } = growingLog(1);
    await expectProblem(
      await send("-/changes", {
        headers: { accept: "text/event-stream", "last-event-id": "x" },
      }),
      { status: 400, code: "invalid-parameter" },
    );
  });
});
