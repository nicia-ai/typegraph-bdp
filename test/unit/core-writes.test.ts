import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import type { TypeGraphStore } from "../../src/adapters/typegraph.ts";
import { LIMITS } from "../../src/contracts.ts";
import { callRequestSchema } from "../../src/contracts/calls.ts";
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
  problemDetail,
  resourceOf,
  send,
  valueOf,
  wholeLog,
} from "./core-calls.ts";
import {
  acmeAuthority,
  acmePackage,
  CLOSED_AT,
  SET1_IMPORTS,
  TRACKER_DEFINITION,
  trackerPackage,
} from "./host-package.ts";
import { storageEngines, success, withStore } from "./storage-engines.ts";

// Core's writes against installed types: what a schema, a relationship policy
// and a registered operation each add to the generic transition.

const ANY_STRING: unknown = expect.any(String);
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
        blocks: [{ target: { id: "e" } }],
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
      // A prefix is taken as it is written, separator included.
      for (const value of ["xy_", "parentid.", "notes/", "notes"]) {
        const { id } = resourceOf(await at({ kind: "prefix", value }));
        expect(id.id.slice(0, value.length)).toBe(value);
        expect(id.id.slice(value.length)).toMatch(/^[\w-]+$/u);
      }
      expect(problemCode(await at({ kind: "prefix", value: "" }))).toBe(
        "invalid-parameter",
      );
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

describe("a write of an ad hoc type", () => {
  it("keeps the name without an authority, and arbitrary keys below the top", async () => {
    await withStore(opened(), async (store) => {
      const body = { title: "n", deep: { "a/b": 1, "": 2, "@": 3 } };
      const made = resourceOf(await create(store, "game/wizard", "w", body));
      expect(made).toMatchObject({ type: "game/wizard", body });
      const edited = resourceOf(await merge(store, "w", { title: "m" }));
      for (const resource of [made, edited])
        expect(resource).not.toHaveProperty("authority");
      expect(edited).toMatchObject({
        type: "game/wizard",
        body: { ...body, title: "m" },
      });
    });
  });

  it.each([
    ["a null body", null],
    ["a scalar", 1],
    ["an array", []],
    ["an empty key", { "": 1 }],
    ["a key with a separator", { "a/b": 1 }],
    ["a key that is a fence", { "-": 1 }],
    ["a key that names a revision", { "a@b": 1 }],
  ])("refuses %s and keeps nothing", async (_name, body) => {
    await withStore(opened(), async (store) => {
      expect(
        problemCode(
          await core(store, "create", {
            type: "note",
            body,
            requestedId: exact("n"),
          }),
        ),
      ).toBe("validation-failed");
      expect((await store.get({ id: idOf("n") })).ok).toBe(false);
    });
  });

  it("is adopted by an installed type only by name, whole or not at all", async () => {
    await withStore(opened(), async (store) => {
      const before = resourceOf(await create(store, "note", "n", { extra: 1 }));
      const adopt = (operations: ReadonlyArray<object>) =>
        core(store, "update", {
          target: { id: "n" },
          type: "Saga",
          body: { kind: "jsonpatch", operations },
        });
      expect(problemCode(await adopt([]))).toBe("validation-failed");
      expect(success(await store.get({ id: idOf("n") }))).toStrictEqual(before);
      expect(
        resourceOf(await adopt([{ op: "remove", path: "/extra" }])),
      ).toMatchObject({
        type: "Saga",
        authority: acmeAuthority("1.0.0"),
      });
    });
  });
});

describe("a state equal under its schema", () => {
  const holder = acmePackage({
    definition: {
      imports: SET1_IMPORTS,
      beadTypes: {
        Holder: {
          properties: {
            tags: { type: "set", items: { type: "string" } },
            near: { type: "core.ref", arguments: [{ type: "any" }] },
            order: { type: "array", items: { type: "string" } },
            open: { type: "any" },
            either: {
              anyOf: [
                { type: "string" },
                { type: "set", items: { type: "string" } },
              ],
            },
          },
        },
      },
    },
  });
  const body = {
    tags: ["a", "b", "c"],
    near: { id: "x" },
    order: ["a", "b"],
    open: [1, { a: 1, b: 2 }],
    either: ["a", "b"],
  };
  it.each([
    ["a set in another order", { tags: ["c", "a", "b"] }, true],
    ["a set in one alternative", { either: ["b", "a"] }, true],
    ["a null scope", { near: { scope: null, id: "x" } }, true],
    ["a number spelled apart", { open: [1.0, { b: 2, a: 1 }] }, true],
    ["another set", { tags: ["a", "b"] }, false],
    ["a pin", { near: { id: "x", rev: "r" } }, false],
    ["an array in another order", { order: ["b", "a"] }, false],
    ["open JSON in another order", { open: [{ a: 1, b: 2 }, 1] }, false],
  ])("holds for %s or not", async (_name, value, equal) => {
    await withStore(engine.open({ packages: [holder] }), async (store) => {
      valueOf(
        await core(store, "create", {
          type: "Holder",
          body,
          requestedId: exact("h"),
        }),
      );
      const reply = success(await merge(store, "h", value));
      expect(reply.outcome.kind).toBe("success");
      expect(reply.transaction === undefined).toBe(equal);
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
    ["itself", { depends: [to("t")] }, "validation-failed"],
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
      const refusals = [];
      for (const dryRun of [true, false]) {
        const refused = await remove(store, "e", { dryRun });
        expect(problemCode(refused)).toBe("referential-integrity");
        refusals.push(problemDetail(refused));
      }
      // One more link changes nothing the caller is told.
      valueOf(await create(store, "Ticket", "blocker", { epic: { id: "e" } }));
      refusals.push(problemDetail(await remove(store, "e", {})));
      expect(new Set(refusals)).toStrictEqual(
        new Set(["A managed link still needs this resource"]),
      );
      valueOf(await remove(store, "blocker"));
      expect(valueOf(await remove(store, "t", { dryRun: true }))).toStrictEqual(
        {
          affected: [{ id: "t" }],
          affectedToken: ANY_STRING,
          cascadeRequired: false,
          dryRun: true,
        },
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
      expect(problemCode(await alias("two", { id: "nowhere" }))).toBe(
        "referential-integrity",
      );
      // Nor may what an alias names become an alias itself.
      valueOf(await create(store, "Saga", "other"));
      expect(
        problemCode(
          await core(store, "update", {
            target: { id: "e" },
            type: "core/Alias",
            body: { kind: "replace", value: { target: { id: "other" } } },
          }),
        ),
      ).toBe("referential-integrity");
      // A pin holds to what its target was, whatever that has become since.
      const { id: was } = resourceOf(await create(store, "Saga", "past"));
      valueOf(await alias("pinned", { id: "past", rev: was.rev }));
      const { id: now } = resourceOf(
        await core(store, "update", {
          target: { id: "past" },
          type: "core/Alias",
          body: { kind: "replace", value: { target: { id: "other" } } },
        }),
      );
      expect(
        problemCode(await alias("two", { id: "past", rev: now.rev })),
      ).toBe("validation-failed");
      // A read answers with the alias, never with what it names.
      expect(
        resourceOf(await core(store, "show", { target: { id: "one" } })),
      ).toMatchObject({
        id: { id: "one" },
        body: { target: { id: "e" } },
      });
      // Retirement leaves an alias as it is, and it can still be edited.
      valueOf(await remove(store, "e"));
      valueOf(
        await core(store, "update", {
          target: { id: "one" },
          metadata: { kind: "merge", value: { kept: true } },
        }),
      );
    });
  });

  it("stores a reference that spells out this scope as one that does not", async () => {
    const home = "https://home.example/bdp/";
    await withStore(opened(), async (store) => {
      valueOf(await create(store, "Saga", "e"));
      const write = async (member: string, args: object) => {
        const called = success(
          await store.call.call({
            home,
            operation: idOf(`sys/packages/core/${member}`),
            request: callRequestSchema.parse({ arguments: args }),
            format: "json",
          }),
        );
        return resourceOf(ok(called.reply)).body;
      };
      const local = { scope: home, id: "e" };
      expect(
        await write("create", {
          type: "Ticket",
          body: { title: "t", epic: local, blocks: [{ target: local }] },
          requestedId: exact("t"),
        }),
      ).toMatchObject({ epic: { id: "e" }, blocks: [{ target: { id: "e" } }] });
      expect(
        await write("update", {
          target: { scope: home, id: "t" },
          body: {
            kind: "jsonpatch",
            operations: [{ op: "add", path: "/seeAlso", value: local }],
          },
        }),
      ).toMatchObject({ seeAlso: { id: "e" } });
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
