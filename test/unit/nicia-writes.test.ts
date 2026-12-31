import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

import { type NiciaOptions, openNiciaStore } from "../../src/adapters/nicia.ts";
import { openSqliteReplies } from "../../src/adapters/nicia/sqlite-replies.ts";
import { type JsonValue, resourceSchema } from "../../src/contracts.ts";
import { replySchema } from "../../src/contracts/calls.ts";
import {
  bodyOf,
  expectProblem,
  JSON_TYPE,
  jsonRequest,
  serve,
} from "./http-fixture.ts";
import { type FakeBrain, fakeBrain } from "./nicia-brain.ts";
import { options, timestamp } from "./nicia-fixture.ts";
import { withScratchLocation } from "./storage-engines.ts";

const AUTHORITY = "urn:nicia:brain:1.0.0";
const RECORD = { type: "Record", authority: AUTHORITY };
const asJson = { headers: { accept: JSON_TYPE } };
const rows = z.array(resourceSchema);
const pageSchema = z.strictObject({ items: rows, next: z.string().optional() });
type RecordPage = z.infer<typeof pageSchema>;
const reference = z.strictObject({ id: z.string() });

type Args = Readonly<Record<string, JsonValue>>;

async function gateway(brain: FakeBrain, extra: Partial<NiciaOptions> = {}) {
  const store = await openNiciaStore({
    ...options,
    fetch: brain.fetch,
    ...extra,
  });
  const { send } = serve({ store, reportFault: () => undefined });
  const post = (operation: string, args: Args, idempotencyKey?: string) =>
    send(
      `sys/packages/${operation}/-/call`,
      jsonRequest({
        arguments: args,
        ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
      }),
    );
  const call = async (operation: string, args: Args, key?: string) =>
    bodyOf(await post(operation, args, key), replySchema);
  const succeed = async (operation: string, args: Args) => {
    const { outcome } = await call(operation, args);
    expect(outcome).toMatchObject({ kind: "success" });
    return outcome.kind === "success" ? outcome.value : null;
  };
  const show = async (id: string) =>
    bodyOf(await send(id, asJson), resourceSchema);
  const list = async (query = "") =>
    bodyOf(await send(`-/list${query}`, asJson), rows);
  return { send, post, call, succeed, show, list };
}

const fault = (code: string, detail?: RegExp) => {
  const stated: unknown =
    detail === undefined ? undefined : expect.stringMatching(detail);
  return {
    outcome: {
      kind: "fault",
      problem: { code, ...(stated === undefined ? {} : { detail: stated }) },
    },
  };
};

const creating = (id: string, body: JsonValue): Args => ({
  ...RECORD,
  body,
  requestedId: { kind: "exact", value: id },
});
const merging = (id: string, value: JsonValue): Args => ({
  target: { id },
  body: { kind: "merge", value },
});
const writes = ({ seen }: FakeBrain) =>
  seen.filter(({ method }) => method === "PATCH" || method === "DELETE");

describe("writes to a Nicia Brain", () => {
  it("creates, updates and deletes a record, answering with what Show serves", async () => {
    const brain = fakeBrain();
    const { succeed, show, send } = await gateway(brain);
    const created = resourceSchema.parse(
      await succeed(
        "core/create",
        creating("acme", {
          kind: "company",
          label: "Acme",
          fields: { tier: "gold", seats: 4, body: "A customer." },
          links: { owner: ["ada"] },
        }),
      ),
    );
    expect(created).toMatchObject({
      id: { id: "acme" },
      ...RECORD,
      body: { kind: "company", fields: { tier: "gold", seats: 4 } },
    });
    const shown = await show("acme");
    expect({ ...shown, metadata: {} }).toStrictEqual({
      ...created,
      metadata: {},
    });
    // A merge replaces each property it names, and leaves the others alone.
    const updated = await succeed(
      "core/update",
      merging("acme", { fields: { tier: "silver", seats: 4 } }),
    );
    expect(updated).toMatchObject({
      body: {
        label: "Acme",
        fields: { tier: "silver", seats: 4 },
        links: { owner: ["ada"] },
      },
    });
    expect(brain.records.get("acme")?.fields).toStrictEqual({
      tier: "silver",
      seats: 4,
    });
    expect(writes(brain).at(-1)?.body).toStrictEqual({
      fields: { tier: "silver", body: null },
    });
    await succeed("core/delete", { target: { id: "acme" } });
    await expectProblem(await send("acme"), {
      status: 404,
      code: "resource-not-found",
    });
  });

  it("changes one field through a JSON Patch, whatever else the record holds", async () => {
    const brain = fakeBrain();
    brain.put("acme", { fields: { tier: "gold", nested: { deep: [1] } } });
    const { succeed, call } = await gateway(brain);
    await succeed("core/update", {
      target: { id: "acme" },
      body: {
        kind: "jsonpatch",
        operations: [{ op: "replace", path: "/fields/tier", value: "silver" }],
      },
    });
    expect(writes(brain)).toMatchObject([
      { body: { fields: { tier: "silver" } } },
    ]);
    expect(
      await call(
        "core/update",
        merging("acme", { fields: { nested: { a: 1 } } }),
      ),
    ).toMatchObject(fault("validation-failed", /fields\/nested/u));
    expect(writes(brain)).toHaveLength(1);
  });

  it("refuses what a Brain cannot keep without writing", async () => {
    const brain = fakeBrain();
    brain.put("acme", { label: "Acme" });
    const { call, post } = await gateway(brain);
    for (const [operation, args, code] of [
      ["core/create", creating("acme", { kind: "rule" }), "identity-taken"],
      ["core/create", creating("a/b", { kind: "rule" }), "invalid-parameter"],
      ["core/create", creating("empty", {}), "validation-failed"],
      ["core/create", creating("own", { validity: {} }), "validation-failed"],
      [
        "core/create",
        { type: "note", body: {}, requestedId: { kind: "exact", value: "n" } },
        "capability-not-supported",
      ],
      [
        "core/create",
        { ...creating("meta", { kind: "rule" }), metadata: { mine: 1 } },
        "validation-failed",
      ],
      [
        "core/create",
        {
          type: "core/Alias",
          body: { target: { id: "acme" } },
          requestedId: { kind: "exact", value: "alias" },
        },
        "capability-not-supported",
      ],
      ["core/update", merging("absent", { label: "x" }), "resource-not-found"],
      ["core/delete", { target: { id: "absent" } }, "resource-not-found"],
      [
        "core/update",
        {
          target: { id: "acme" },
          body: { kind: "replace", value: { kind: "rule" } },
        },
        "validation-failed",
      ],
    ] as const)
      expect({ args, ...(await call(operation, args)) }).toMatchObject({
        args,
        ...fault(code),
      });
    expect(writes(brain)).toHaveLength(0);
    // The scope has no revisions to compare, so the guard is refused outright.
    await expectProblem(
      await post("core/update", {
        ...merging("acme", { label: "x" }),
        ifRevision: "r1",
      }),
      { status: 501, code: "capability-not-supported" },
    );
  });

  it("relays Nicia's own words for a write its schema refuses", async () => {
    const { call } = await gateway(fakeBrain());
    expect(
      await call("core/create", creating("acme", { kind: "undeclared" })),
    ).toMatchObject(fault("validation-failed", /no kind of this Brain/u));
  });

  it("evaluates a guard and a merge again over what a racing write left", async () => {
    let raced = false;
    const brain = fakeBrain({
      before: ({ method }, { put }) => {
        if (method !== "PATCH" || raced) return undefined;
        raced = true;
        put("acme", { fields: { tier: "gold", seats: 9 } });
        return undefined;
      },
    });
    brain.put("acme", { fields: { tier: "gold", seats: 4 } });
    const { call, succeed } = await gateway(brain);
    const guarded = (seats: number): Args => ({
      ...merging("acme", { label: "Guarded" }),
      precondition: [
        {
          kind: "compare",
          field: ["body", "fields", "seats"],
          op: "eq",
          value: seats,
        },
      ],
    });
    expect(await call("core/update", guarded(4))).toMatchObject(
      fault("precondition-failed"),
    );
    expect(brain.records.get("acme")?.label).toBeUndefined();
    raced = false;
    await succeed("core/update", merging("acme", { label: "Merged" }));
    expect(brain.records.get("acme")).toMatchObject({
      label: "Merged",
      fields: { seats: 9 },
    });
  });

  it("gives up on a record that never holds still, having written nothing", async () => {
    const brain = fakeBrain({
      before: ({ method }, { put }) => {
        if (method === "PATCH") put("acme", { label: "Theirs" });
        return undefined;
      },
    });
    brain.put("acme", { label: "Theirs" });
    const { call } = await gateway(brain);
    expect(
      await call("core/update", merging("acme", { label: "Mine" })),
    ).toMatchObject(fault("temporarily-unavailable"));
    expect(brain.records.get("acme")?.label).toBe("Theirs");
  });

  it("says a write landed when another one hides its result", async () => {
    const brain = fakeBrain({
      applied: (id, { put }) => {
        put(id, { label: "Theirs" });
      },
    });
    const { call } = await gateway(brain);
    expect(
      await call("core/create", creating("acme", { label: "Mine" })),
    ).toMatchObject(fault("committed-result-unavailable"));
  });
});

describe("a write a Brain's policy would hold for review", () => {
  it("is refused, names the operation to use and leaves nothing waiting", async () => {
    const brain = fakeBrain({ policy: () => "review" });
    brain.put("acme", {});
    const { call } = await gateway(brain);
    for (const [operation, args] of [
      ["core/create", creating("new", { label: "New" })],
      ["core/update", merging("acme", { label: "New" })],
      ["core/delete", { target: { id: "acme" } }],
    ] as const)
      expect(await call(operation, args)).toMatchObject(
        fault("forbidden", /sys\/packages\/nicia\/propose/u),
      );
    expect(brain.changes.size).toBe(0);
    expect(writes(brain).map(({ query }) => query)).toStrictEqual(
      Array.from({ length: 3 }, () => ({ review: "refuse" })),
    );
  });

  it("is never reported as made, even by an API that held it anyway", async () => {
    const brain = fakeBrain({ policy: () => "review", review: "ignored" });
    const { call } = await gateway(brain);
    expect(
      await call("core/create", creating("acme", { label: "New" })),
    ).toMatchObject(fault("upstream-failure", /left this write waiting/u));
  });

  it("is refused where policy rejects it", async () => {
    const { call } = await gateway(fakeBrain({ policy: () => "reject" }));
    expect(
      await call("core/create", creating("acme", { label: "New" })),
    ).toMatchObject(fault("forbidden", /Not allowed/u));
  });
});

describe("proposals", () => {
  const reviewed = { capabilities: ["review"] } as const;
  const proposing = async (
    gate: Awaited<ReturnType<typeof gateway>>,
    write: Args,
  ) => reference.parse(await gate.succeed("nicia/propose", write)).id;

  it("wait even where policy admits the write, and apply once approved", async () => {
    const brain = fakeBrain(reviewed);
    brain.put("acme", { fields: { tier: "gold" } });
    const gate = await gateway(brain);
    const id = await proposing(gate, {
      update: merging("acme", { fields: { tier: "silver" } }),
    });
    expect(brain.records.get("acme")?.fields).toStrictEqual({ tier: "gold" });
    const waiting = await gate.show(id);
    expect(waiting).toMatchObject({
      type: "Proposal",
      authority: AUTHORITY,
      body: {
        decision: "pending",
        application: "not_applied",
        records: [{ id: "acme", after: { tier: "silver" } }],
        createdAt: timestamp,
      },
    });
    expect(await gate.list()).toContainEqual(waiting);
    const proposal = { id };
    expect(await gate.call("nicia/apply", { proposal })).toMatchObject(
      fault("precondition-failed", /not approved/u),
    );
    expect(await gate.succeed("nicia/approve", { proposal })).toMatchObject({
      body: { decision: "approved" },
    });
    expect(await gate.succeed("nicia/apply", { proposal })).toMatchObject({
      body: { application: "applied" },
    });
    expect(brain.records.get("acme")?.fields).toStrictEqual({ tier: "silver" });
    await expectProblem(await gate.send(id), {
      status: 404,
      code: "resource-not-found",
    });
  });

  it("fail to apply once their record has moved", async () => {
    const brain = fakeBrain(reviewed);
    brain.put("acme", { label: "First" });
    const gate = await gateway(brain);
    const proposal = {
      id: await proposing(gate, { delete: { target: { id: "acme" } } }),
    };
    await gate.succeed("nicia/approve", { proposal });
    brain.put("acme", { label: "Second" });
    expect(await gate.call("nicia/apply", { proposal })).toMatchObject(
      fault("precondition-failed", /has moved/u),
    );
    expect(brain.records.get("acme")?.label).toBe("Second");
  });

  it("are gone once rejected", async () => {
    const brain = fakeBrain(reviewed);
    const gate = await gateway(brain);
    const id = await proposing(gate, {
      create: creating("acme", { label: "A" }),
    });
    await gate.succeed("nicia/reject", {
      proposal: { id },
      reason: "Duplicate",
    });
    expect((await gate.list()).map((item) => item.id.id)).not.toContain(id);
    expect(brain.records.size).toBe(0);
  });

  it("are checked like the write they stand for", async () => {
    const brain = fakeBrain(reviewed);
    brain.put("acme", { label: "Acme" });
    const { call, post } = await gateway(brain);
    for (const [args, code] of [
      [{ update: merging("absent", { label: "x" }) }, "resource-not-found"],
      [{ update: merging("acme", { label: "Acme" }) }, "validation-failed"],
      [{ update: merging("acme", { release: {} }) }, "validation-failed"],
      [
        { delete: { target: { id: "acme" }, dryRun: true } },
        "validation-failed",
      ],
    ] as const)
      expect({ args, ...(await call("nicia/propose", args)) }).toMatchObject({
        args,
        ...fault(code),
      });
    for (const args of [
      {},
      {
        update: merging("acme", { label: "x" }),
        delete: { target: { id: "acme" } },
      },
    ])
      await expectProblem(await post("nicia/propose", args), {
        status: 400,
        code: "invalid-parameter",
      });
    expect(brain.changes.size).toBe(0);
  });

  it("can be made but neither seen nor decided by a key that cannot review", async () => {
    const brain = fakeBrain({ policy: () => "review" });
    const gate = await gateway(brain);
    const id = await proposing(gate, {
      create: creating("acme", { label: "A" }),
    });
    await expectProblem(await gate.send(id), {
      status: 404,
      code: "resource-not-found",
    });
    expect((await gate.list()).map((item) => item.type)).not.toContain(
      "Proposal",
    );
    for (const operation of ["nicia/approve", "nicia/apply"])
      expect(await gate.call(operation, { proposal: { id } })).toMatchObject(
        fault("forbidden"),
      );
  });
});

describe("listing a Nicia Brain", () => {
  it("walks records, proposals and descriptors in byte order, each as Show serves it", async () => {
    const brain = fakeBrain({ capabilities: ["review"] });
    const ids = Array.from({ length: 230 }, (_, index) => `r-${String(index)}`);
    for (const id of [...ids, "proposals", "proposals-a", "proposals0", "zeta"])
      brain.put(id, { fields: { body: `Prose of ${id}` } });
    const gate = await gateway(brain);
    await gate.succeed("nicia/propose", {
      update: merging("zeta", { label: "Z" }),
    });
    const walked = await gate.list("?includeSystem=true");
    const found = walked.map(({ id }) => id.id);
    const bytes = found.toSorted((left, right) =>
      Buffer.compare(Buffer.from(left), Buffer.from(right)),
    );
    expect(found).toStrictEqual(bytes);
    expect(new Set(found).size).toBe(found.length);
    expect(found).toEqual(expect.arrayContaining([...brain.records.keys()]));
    expect(walked.filter(({ type }) => type === "Proposal")).toHaveLength(1);
    const listed = walked.find(({ id }) => id.id === "r-17");
    const shown = await gate.show("r-17");
    expect({ ...listed, metadata: {} }).toStrictEqual({
      ...shown,
      metadata: {},
    });
  });

  it("refuses more than it holds at once, and reaches all of it in windows", async () => {
    const brain = fakeBrain();
    const ids = Array.from(
      { length: 2001 },
      (_, index) => `r-${String(index).padStart(4, "0")}`,
    );
    for (const id of ids) brain.put(id, {});
    const { list, send } = await gateway(brain);
    for (const [query, status, code] of [
      ["", 422, "limit-exceeded"],
      ["?limit=0", 422, "limit-exceeded"],
      ["?bdp-page-size=2&bdp-format=page", 422, "limit-exceeded"],
      ["?limit=2001", 400, "invalid-parameter"],
    ] as const)
      await expectProblem(
        await send(`-/list${query}`, asJson),
        { status, code },
        query,
      );
    const first = await list("?orderById=true&limit=2000");
    expect(first.map(({ id }) => id.id)).toStrictEqual(ids.slice(0, 2000));
    const last = await list("?orderById=true&afterId=r-1999");
    expect(last.map(({ id }) => id.id)).toStrictEqual(["r-2000"]);
    // A predicate is bounded by what matches, not by what is read.
    expect(await list("?type=Proposal")).toStrictEqual([]);
  });

  it("stops at a limit, and pages the rest from one reading", async () => {
    const brain = fakeBrain();
    for (const id of ["0", "a", "r", "r-1", "r-10", "r-2", "z"])
      brain.put(id, {});
    const { list, send } = await gateway(brain);
    const all = (await list()).map(({ id }) => id.id);
    expect(all).toStrictEqual(["0", "a", "r", "r-1", "r-10", "r-2", "z"]);
    expect((await list("?limit=3")).map(({ id }) => id.id)).toStrictEqual(
      all.slice(0, 3),
    );
    const paged: string[] = [];
    let next: string | undefined = "-/list?bdp-page-size=3&bdp-format=page";
    while (next !== undefined) {
      const page: RecordPage = await bodyOf(await send(next), pageSchema);
      paged.push(...page.items.map(({ id }) => id.id));
      brain.put(`later-${String(paged.length)}`, {});
      next = page.next;
    }
    expect(paged).toStrictEqual(all);
  });
});

describe("idempotency keys", () => {
  const open: (() => Promise<void>)[] = [];
  const replies = async () => {
    const log = await openSqliteReplies({
      path: ":memory:",
      brainId: options.brainId,
    });
    open.push(log.close);
    return log;
  };
  afterEach(async () => {
    for (const close of open.splice(0)) await close();
  });
  const args = creating("acme", { label: "Acme" });

  it("are refused where no reply is kept", async () => {
    const brain = fakeBrain();
    const { post } = await gateway(brain);
    await expectProblem(await post("core/create", args, "k"), {
      status: 501,
      code: "capability-not-supported",
    });
    expect(writes(brain)).toHaveLength(0);
  });

  it("replay the one reply they earned and refuse another request", async () => {
    const brain = fakeBrain();
    const { call, post } = await gateway(brain, { replies: await replies() });
    const first = await call("core/create", args, "k");
    expect(first.outcome.kind).toBe("success");
    expect(await call("core/create", args, "k")).toStrictEqual(first);
    await expectProblem(
      await post("core/create", creating("acme", { label: "Other" }), "k"),
      { status: 400, code: "invalid-parameter" },
    );
    const refusal = await call("core/create", args, "again");
    expect(refusal).toMatchObject(fault("identity-taken"));
    expect(await call("core/create", args, "again")).toStrictEqual(refusal);
    expect(writes(brain)).toHaveLength(1);
  });

  it("bind a Call that only reads as they bind a write", async () => {
    const brain = fakeBrain();
    const { call, post } = await gateway(brain, { replies: await replies() });
    await call("core/create", args);
    const shown = { target: { id: "acme" } };
    const first = await call("core/show", shown, "k");
    expect(first.outcome.kind).toBe("success");
    expect(await call("core/show", shown, "k")).toStrictEqual(first);
    await expectProblem(
      await post("core/show", { target: { id: "nicia" } }, "k"),
      { status: 400, code: "invalid-parameter" },
    );
  });

  it("never run a write again whose outcome was lost", async () => {
    const brain = fakeBrain({
      applied: () => {
        throw new TypeError("connection reset");
      },
    });
    const { call, post } = await gateway(brain, { replies: await replies() });
    expect(await call("core/create", args, "k")).toMatchObject(
      fault("upstream-failure"),
    );
    await expectProblem(await post("core/create", args, "k"), {
      status: 503,
      code: "outcome-unknown",
    });
    expect(writes(brain)).toHaveLength(1);
  });

  it("are free again when the Call failed before it could write", async () => {
    let down = true;
    const brain = fakeBrain({
      before: ({ path }) =>
        down && path.startsWith("/records/") ?
          new Response("", { status: 503 })
        : undefined,
    });
    const { call } = await gateway(brain, { replies: await replies() });
    expect(await call("core/create", args, "k")).toMatchObject(
      fault("upstream-failure"),
    );
    down = false;
    expect(await call("core/create", args, "k")).toMatchObject({
      outcome: { kind: "success" },
    });
  });

  it("belong to one Brain in a file that several share", async () => {
    await withScratchLocation(async (path) => {
      const logs = await Promise.all(
        ["brain-one", "brain-two"].map((brainId) =>
          openSqliteReplies({ path, brainId }),
        ),
      );
      open.push(...logs.map(({ close }) => close));
      for (const log of logs) {
        const brain = fakeBrain();
        const { call } = await gateway(brain, { replies: log });
        expect(await call("core/create", args, "k")).toMatchObject({
          outcome: { kind: "success" },
        });
        expect(writes(brain)).toHaveLength(1);
      }
      for (const close of open.splice(0)) await close();
    });
  });

  it("let one of two concurrent Calls write", async () => {
    const brain = fakeBrain();
    const log = await replies();
    const gates = [
      await gateway(brain, { replies: log }),
      await gateway(brain, { replies: log }),
    ];
    const answers = await Promise.all(
      gates.map(({ post }) => post("core/create", args, "k")),
    );
    expect(answers.map(({ status }) => status).toSorted()).toStrictEqual([
      200, 503,
    ]);
    expect(writes(brain)).toHaveLength(1);
  });
});
