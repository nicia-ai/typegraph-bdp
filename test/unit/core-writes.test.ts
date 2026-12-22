import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import type { TypeGraphStore } from "../../src/adapters/typegraph.ts";
import { LIMITS } from "../../src/contracts.ts";
import {
  type Implementation,
  succeed,
  valueOf as inner,
} from "../../src/engine/implementation.ts";
import { ok, requireDefined } from "../../src/result.ts";
import {
  core,
  idOf,
  problemCode,
  resourceOf,
  send,
  valueOf,
  wholeLog,
} from "./core-calls.ts";
import {
  acmeAuthority,
  CLOSED_AT,
  TRACKER_DEFINITION,
  trackerPackage,
} from "./host-package.ts";
import { storageEngines, success, withStore } from "./storage-engines.ts";

// Core's writes against installed types: what a schema, a relationship policy
// and a registered operation each add to the generic transition.

const exact = (value: string) => ({ kind: "exact", value });
const to = (id: string) => ({ target: { id } });

type Store = TypeGraphStore;
const create = (
  store: Store,
  type: string,
  id: string,
  body: Readonly<Record<string, unknown>> = {},
) => {
  const fields: Readonly<Record<string, unknown>> = { title: id, ...body };
  return core(store, "create", {
    type,
    body: Object.fromEntries(
      Object.entries(fields).filter(([, value]) => value !== undefined),
    ),
    requestedId: exact(id),
  });
};
const merge = (store: Store, id: string, value: object) =>
  core(store, "update", { target: { id }, body: { kind: "merge", value } });
const remove = (store: Store, id: string, args: object = {}) =>
  core(store, "delete", { target: { id }, ...args });

const engine = requireDefined(storageEngines[0], "No storage engine");
const opened = (): Promise<Store> =>
  engine.open({ packages: [trackerPackage()] });

describe("a write of an installed type", () => {
  it("fills creation defaults, names the authority and stores no computed member", async () => {
    await withStore(opened(), async (store) => {
      const epic = resourceOf(await create(store, "Saga", "e"));
      expect(epic).toMatchObject({
        type: "Saga",
        authority: acmeAuthority("1.0.0"),
        body: { title: "e" },
      });
      const task = resourceOf(
        await create(store, "Ticket", "t", { blocks: [to("e")] }),
      );
      expect(task.body).toStrictEqual({
        state: "open",
        title: "t",
        blocks: [{ source: task.id, target: { id: "e" } }],
      });
    });
  });

  it.each([
    ["a missing property", "Saga", { title: undefined }],
    ["an undeclared property", "Saga", { extra: 1 }],
    ["a value outside its alternatives", "Ticket", { state: "later" }],
    ["a constraint", "Saga", { title: "" }],
    ["a member only the service writes", "Ticket", { closedAt: "now" }],
    [
      "a computed source",
      "Ticket",
      { blocks: [{ source: { id: "x" }, ...to("x") }] },
    ],
    ["an abstract type", "Item", {}],
    ["a type only the service creates", "core/Capabilities", {}],
  ])("refuses %s", async (_name, type, body) => {
    await withStore(opened(), async (store) => {
      expect(problemCode(await create(store, type, "refused", body))).toBe(
        "validation-failed",
      );
      const events = await wholeLog(store);
      expect(events.map(({ kind }) => kind)).toStrictEqual([
        "call-enter",
        "call-leave",
      ]);
    });
  });

  it("refuses the service's own identities and IDs it could not address", async () => {
    await withStore(opened(), async (store) => {
      const at = (requestedId: object) =>
        core(store, "create", { type: "note", body: {}, requestedId });
      for (const id of ["sys", "sys/x", "sys/packages/acme/Ticket"])
        expect(problemCode(await at(exact(id)))).toBe("invalid-parameter");
      const prefixed = resourceOf(await at({ kind: "prefix", value: "a/b" }));
      expect(prefixed.id.id).toMatch(/^a\/b\/[^/]+$/u);
      expect(
        problemCode(
          await at({ kind: "prefix", value: "x".repeat(LIMITS.idLength) }),
        ),
      ).toBe("invalid-parameter");
    });
  });

  it("mints no revision for a state equal to the current one", async () => {
    await withStore(opened(), async (store) => {
      const before = resourceOf(await create(store, "Saga", "e"));
      const reply = success(await merge(store, "e", { title: "e" }));
      expect(reply.transaction).toBeUndefined();
      expect(resourceOf(ok(reply))).toStrictEqual(before);
    });
  });
});

describe("a managed relationship", () => {
  it.each([
    [
      "a target that does not exist",
      { blocks: [to("nowhere")] },
      "referential-integrity",
    ],
    ["a target of another type", { epic: { id: "t2" } }, "validation-failed"],
    [
      "a pinned target",
      { blocks: [{ target: { id: "e", rev: "r" } }] },
      "validation-failed",
    ],
    [
      "a target in another scope",
      {
        blocks: [{ target: { scope: "https://other.example/", id: "e" } }],
      },
      "validation-failed",
    ],
    ["itself", { depends: [to("t")] }, "referential-integrity"],
    ["one pair twice", { blocks: [to("e"), to("e")] }, "referential-integrity"],
  ])("refuses %s", async (_name, body, code) => {
    await withStore(opened(), async (store) => {
      for (const [type, id] of [
        ["Saga", "e"],
        ["Ticket", "t2"],
      ] as const)
        valueOf(await create(store, type, id));
      expect(problemCode(await create(store, "Ticket", "t", body))).toBe(code);
    });
  });

  it("lets an ordinary reference dangle, though not point at another type", async () => {
    await withStore(opened(), async (store) => {
      valueOf(await create(store, "Ticket", "t", { seeAlso: { id: "later" } }));
      expect(problemCode(await create(store, "Ticket", "later"))).toBe(
        undefined,
      );
      valueOf(await create(store, "Saga", "e"));
      valueOf(await create(store, "Ticket", "u", { seeAlso: { id: "e" } }));
    });
  });

  it("finds a cycle through every descendant of an acyclic family", async () => {
    await withStore(opened(), async (store) => {
      valueOf(await create(store, "Ticket", "a"));
      valueOf(await create(store, "Ticket", "b", { blocks: [to("a")] }));
      valueOf(await create(store, "Ticket", "c", { depends: [to("b")] }));
      expect(problemCode(await merge(store, "a", { blocks: [to("c")] }))).toBe(
        "referential-integrity",
      );
      valueOf(await merge(store, "c", { depends: [] }));
      valueOf(await merge(store, "a", { blocks: [to("c")] }));
    });
  });

  it("restricts retirement while an incoming link survives, and previews the same answer", async () => {
    await withStore(opened(), async (store) => {
      valueOf(await create(store, "Saga", "e"));
      valueOf(await create(store, "Ticket", "t", { epic: { id: "e" } }));
      for (const dryRun of [true, false])
        expect(problemCode(await remove(store, "e", { dryRun }))).toBe(
          "referential-integrity",
        );
      expect(valueOf(await remove(store, "t", { dryRun: true }))).toStrictEqual(
        { affected: [{ id: "t" }], cascadeRequired: false, dryRun: true },
      );
      expect(success(await store.get({ id: idOf("t") })).body).toBeTruthy();
      valueOf(await remove(store, "t"));
      valueOf(await remove(store, "e"));
    });
  });

  it("refuses to retype a resource that links still require", async () => {
    await withStore(opened(), async (store) => {
      valueOf(await create(store, "Saga", "e"));
      valueOf(await create(store, "Ticket", "t", { epic: { id: "e" } }));
      const retyped = await core(store, "update", {
        target: { id: "e" },
        type: "my/note",
      });
      expect(problemCode(retyped)).toBe("referential-integrity");
      valueOf(await remove(store, "t"));
      expect(
        resourceOf(
          await core(store, "update", { target: { id: "e" }, type: "my/note" }),
        ),
      ).toMatchObject({ type: "my/note" });
    });
  });

  it("keeps an alias one step from a resource", async () => {
    await withStore(opened(), async (store) => {
      const alias = (id: string, target: object) =>
        core(store, "create", {
          type: "core/Alias",
          body: { target },
          requestedId: exact(id),
        });
      valueOf(await create(store, "Saga", "e"));
      valueOf(await alias("one", { id: "e" }));
      for (const target of [
        { id: "one" },
        { id: "two" },
        { scope: "https://other.example/", id: "e" },
      ])
        expect(problemCode(await alias("two", target))).toBe(
          "validation-failed",
        );
    });
  });
});

describe("a registered write", () => {
  it("runs for its own type and its refinements, wherever the update came from", async () => {
    await withStore(opened(), async (store) => {
      for (const id of ["by-core", "by-name"])
        valueOf(await create(store, "Ticket", id));
      const closes = (id: string) => ({
        target: { id },
        body: { kind: "merge", value: { state: "closed" } },
      });
      const closed = { state: "closed", closedAt: CLOSED_AT };
      expect(
        resourceOf(await core(store, "update", closes("by-core"))).body,
      ).toMatchObject(closed);
      const named = idOf("sys/packages/acme/updateTask");
      expect(
        resourceOf(await send(store, named, { arguments: closes("by-name") }))
          .body,
      ).toMatchObject(closed);
      valueOf(await create(store, "Saga", "e"));
      expect(
        problemCode(
          await send(store, named, {
            arguments: {
              target: { id: "e" },
              body: { kind: "merge", value: { notes: "x" } },
            },
          }),
        ),
      ).toBe("invalid-parameter");
    });
  });

  it("checks what the caller wrote before the operation completes it", async () => {
    await withStore(opened(), async (store) => {
      valueOf(await create(store, "Ticket", "t"));
      expect(
        problemCode(
          await merge(store, "t", { state: "closed", closedAt: "forged" }),
        ),
      ).toBe("validation-failed");
      valueOf(await merge(store, "t", { state: "closed" }));
      // The stamp survives a replacement that leaves it out.
      expect(
        resourceOf(
          await core(store, "update", {
            target: { id: "t" },
            body: { kind: "replace", value: { title: "t", state: "open" } },
          }),
        ).body,
      ).toStrictEqual({ title: "t", state: "open", closedAt: CLOSED_AT });
    });
  });
});

describe("a host operation", () => {
  const split = {
    parameters: { titles: { type: "array", items: { type: "string" } } },
    success: { type: "array", items: { type: "string" } },
  };
  const edits = {
    parameters: { target: { type: "string" }, value: { type: "any" } },
  };
  // Merges a value into a body through one of the context's updates.
  const merging = (write: "update" | "maintain"): Implementation => ({
    prepare: ({ arguments: { target = null, value = null } }) =>
      ok((context) =>
        context[write]({
          target: { id: target },
          body: { kind: "merge", value },
        }),
      ),
  });
  let store: Store;
  beforeAll(async () => {
    store = await engine.open({
      packages: [
        trackerPackage({
          definition: {
            operations: {
              ...TRACKER_DEFINITION.operations,
              split,
              lies: { success: { type: "string" } },
              declines: { failure: { type: "string" } },
              misdeclines: { failure: { type: "string" } },
              undeclared: {},
              assigns: edits,
              maintains: edits,
            },
          },
          operations: {
            assigns: merging("update"),
            maintains: merging("maintain"),
            split: {
              prepare: ({ arguments: { titles } }) =>
                ok(async (context) => {
                  const ids: string[] = [];
                  const listed = z
                    .array(z.string())
                    .parse(Array.isArray(titles) ? titles : []);
                  for (const title of listed) {
                    const made = inner(
                      await context.create({
                        type: "Saga",
                        body: { title },
                        requestedId: exact(`split/${title}`),
                      }),
                    );
                    if (!made.ok) return made.error;
                    ids.push(`split/${title}`);
                  }
                  return succeed(ids);
                }),
            },
            lies: {
              prepare: () =>
                ok(async (context) => {
                  await context.create({
                    type: "Saga",
                    body: { title: "never" },
                    requestedId: exact("never"),
                  });
                  return succeed(1);
                }),
            },
            declines: {
              prepare: () =>
                ok(async (context) => {
                  await context.create({
                    type: "Saga",
                    body: { title: "never" },
                    requestedId: exact("never"),
                  });
                  return { kind: "failure", error: "not today" };
                }),
            },
            misdeclines: {
              prepare: () =>
                ok(() => Promise.resolve({ kind: "failure", error: 5 })),
            },
            undeclared: {
              prepare: () =>
                ok(() => Promise.resolve({ kind: "failure", error: "no" })),
            },
          },
        }),
      ],
    });
  });
  afterAll(() => store.close());
  const run = (member: string, args: object = {}) =>
    send(store, idOf(`sys/packages/acme/${member}`), { arguments: args });

  it("commits all of its writes in one transaction, or none of them", async () => {
    expect(valueOf(await run("split", { titles: ["a", "b"] }))).toStrictEqual([
      "split/a",
      "split/b",
    ]);
    const created = (await wholeLog(store)).filter(
      (event) => event.kind === "created",
    );
    expect(created.map(({ lastInTransaction }) => lastInTransaction)).toEqual([
      false,
      true,
    ]);
    expect(new Set(created.map(({ transaction }) => transaction)).size).toBe(1);
    expect(problemCode(await run("split", { titles: ["c", "a"] }))).toBe(
      "identity-taken",
    );
    expect(await store.get({ id: idOf("split/c") })).toMatchObject({
      ok: false,
      error: { code: "resource-not-found" },
    });
  });

  it("sets service-only members of its own package's types and no other's", async () => {
    valueOf(await create(store, "Ticket", "kept"));
    valueOf(
      await create(store, "Comment", "remark", {
        title: undefined,
        target: { id: "kept" },
        body: "text",
      }),
    );
    const closing = { target: "kept", value: { closedAt: "then" } };
    expect(success(await run("assigns", closing)).outcome).toMatchObject({
      kind: "fault",
      problem: { code: "validation-failed" },
    });
    expect(valueOf(await run("maintains", closing))).toMatchObject({
      body: { closedAt: "then" },
    });
    const before = (await wholeLog(store)).length;
    await expect(
      run("maintains", { target: "remark", value: { author: "someone" } }),
    ).rejects.toThrow(/its own package's types/u);
    expect(await wholeLog(store)).toHaveLength(before);
  });

  it("commits nothing it staged when it declines or breaks its own signature", async () => {
    expect(success(await run("declines")).outcome).toStrictEqual({
      kind: "failure",
      error: "not today",
    });
    const before = (await wholeLog(store)).length;
    await expect(run("lies")).rejects.toThrow(/broke its signature/u);
    await expect(run("misdeclines")).rejects.toThrow(/broke its signature/u);
    await expect(run("undeclared")).rejects.toThrow(/declares no failure/u);
    expect(await wholeLog(store)).toHaveLength(before);
    expect(await store.get({ id: idOf("never") })).toMatchObject({
      ok: false,
      error: { code: "resource-not-found" },
    });
  });

  it("refuses arguments its signature does not take before it runs", async () => {
    const before = (await wholeLog(store)).length;
    for (const args of [{}, { titles: [1] }, { titles: [], extra: 1 }])
      expect(await run("split", args)).toMatchObject({
        ok: false,
        error: { code: "invalid-parameter" },
      });
    expect(await run("missing")).toMatchObject({
      ok: false,
      error: { code: "resource-not-found" },
    });
    expect(await wholeLog(store)).toHaveLength(before);
  });
});
