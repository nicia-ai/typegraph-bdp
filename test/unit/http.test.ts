import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import type { TypeGraphStore } from "../../src/adapters/typegraph.ts";
import { PROTOCOL_VERSION, resourceSchema } from "../../src/contracts.ts";
import { replySchema } from "../../src/contracts/calls.ts";
import {
  changeEventSchema,
  importReportSchema,
} from "../../src/contracts/transfer.ts";
import { succeed } from "../../src/engine/implementation.ts";
import { AppError, UpstreamError } from "../../src/errors.ts";
import {
  authorizeBearer,
  bearerTokenSchema,
  digestBearer,
} from "../../src/http/bearer.ts";
import { err, ok } from "../../src/result.ts";
import type { BdpStore } from "../../src/store.ts";
import { core, valueOf } from "./core-calls.ts";
import { acmePackage, trackerPackage } from "./host-package.ts";
import {
  accepting,
  bodyOf,
  callPath,
  expectProblem,
  frontMatterOf,
  JSON_TYPE,
  JSONL_TYPE,
  jsonOf,
  jsonRequest,
  linesOf,
  nextOf,
  PAGE_TYPE,
  SCOPE_URL,
  serve,
} from "./http-fixture.ts";
import { storageEngines } from "./storage-engines.ts";

// The HTTP face of a versioned scope, from routing to every intrinsic's wire
// contract. The conformance suite runs the shared cases against every engine.

const TOKEN = bearerTokenSchema.parse("a".repeat(43));
const MARKDOWN_TYPE = "text/markdown; charset=utf-8";
const rows = z.array(resourceSchema);
// Matchers typed as what they match, so an expected object stays typed.
const ANY_STRING: unknown = expect.any(String);
const A_CAUSE: unknown = expect.stringMatching(/^[\da-f-]{36}$/u);

let store: TypeGraphStore;
beforeAll(async () => {
  const [engine] = storageEngines;
  store = await (engine ?? never()).open({ packages: [trackerPackage()] });
  for (const id of ["a", "b/c", "d"])
    valueOf(
      await core(store, "create", {
        type: "Saga",
        body: { title: `Saga ${id}`, notes: "Some *notes*." },
        requestedId: { kind: "exact", value: id },
      }),
    );
  valueOf(
    await core(store, "update", {
      target: { id: "d" },
      body: { kind: "merge", value: { title: "Renamed" } },
    }),
  );
});
afterAll(() => store.close());
function never(): never {
  throw new AppError("internal", "No storage engine");
}
const open = () => serve({ store });

describe("routing a request", () => {
  it("serves the root to anyone, and everything else only to an admitted caller", async () => {
    let reads = 0;
    const counted: BdpStore = {
      ...store,
      get: (input) => {
        reads += 1;
        return store.get(input);
      },
    };
    const { send } = serve({
      store: counted,
      authorize: authorizeBearer(digestBearer(TOKEN)),
    });
    expect((await send("", accepting(JSON_TYPE))).status).toBe(200);
    for (const path of ["a", "-/list", "-/types", "nowhere", "a/-/nope"]) {
      const refused = await send(path);
      expect({ path, status: refused.status }).toStrictEqual({
        path,
        status: 401,
      });
      expect(refused.headers.get("www-authenticate")).toMatch(/^Bearer/u);
    }
    expect(reads).toBe(0);
    const admitted = await send("a", {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(admitted.status).toBe(200);
    expect(admitted.headers.get("cache-control")).toBe("private, no-cache");
    expect(reads).toBe(1);
  });

  it.each([
    ["a missing resource", "nowhere", 404, "resource-not-found"],
    ["an unknown scope action", "-/nope", 404, "resource-not-found"],
    ["an unknown resource action", "a/-/nope", 404, "resource-not-found"],
    ["a bare fence segment", "a/-", 404, "resource-not-found"],
    ["an encoded separator", "a%2Fb", 400, "invalid-parameter"],
    ["broken percent-encoding", "a%E0", 400, "invalid-parameter"],
    ["an ID past the length limit", "x".repeat(257), 400, "invalid-parameter"],
    ["an unknown query parameter", "a?x=1", 400, "invalid-parameter"],
    [
      "a repeated query parameter",
      "-/list?limit=1&limit=2",
      400,
      "invalid-parameter",
    ],
    ["a zero limit", "a/-/revisions?limit=0", 400, "invalid-parameter"],
    ["a cursor no List has", "-/list?after=b", 400, "invalid-parameter"],
    ["a signed limit", "-/list?limit=-1", 400, "invalid-parameter"],
  ])("refuses %s", async (_name, path, status, code) => {
    await expectProblem(await open().send(path), { status, code });
  });

  it("reads the whole path ahead of the fence as one ID", async () => {
    const { send } = open();
    const show = await bodyOf(
      await send("b/c", accepting(JSON_TYPE)),
      resourceSchema,
    );
    expect(show.id.id).toBe("b/c");
    const history = await bodyOf(await send("b/c/-/revisions"), rows);
    expect(history.map(({ id }) => id.id)).toStrictEqual(["b/c"]);
  });

  it("answers a method the route does not take with the methods it does", async () => {
    const { send } = open();
    for (const [path, method, allow] of [
      ["a", "POST", "OPTIONS, GET, HEAD"],
      ["-/import", "GET", "OPTIONS, POST"],
      [callPath("create"), "PUT", "OPTIONS, POST"],
      ["", "DELETE", "OPTIONS, GET, HEAD"],
    ] as const) {
      const response = await send(path, { method });
      expect(response.headers.get("allow")).toBe(allow);
      await expectProblem(response, {
        status: 405,
        code: "method-not-allowed",
      });
    }
  });

  it("refuses service metadata the capabilities do not declare", async () => {
    await expectProblem(
      await open().send("a", { headers: { "BDP-Meta-Trace": "1" } }),
      { status: 400, code: "invalid-parameter" },
    );
  });

  it("answers HEAD with the headers of GET and no body", async () => {
    const { send } = open();
    const got = await send("a");
    const head = await send("a", { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
    expect(head.headers.get("etag")).toBe(got.headers.get("etag"));
  });

  it("answers a capability this scope lacks as not supported", async () => {
    const {
      revisions: _revisions,
      changes: _changes,
      call: _call,
      export: _export,
      import: _import,
      ...readOnly
    } = store;
    const { send } = serve({
      store: readOnly,
    });
    for (const [path, init] of [
      ["a/-/revisions", {}],
      ["-/changes", accepting(JSONL_TYPE)],
      ["-/export", {}],
      [
        "-/import",
        { method: "POST", headers: { "content-type": JSONL_TYPE }, body: "" },
      ],
      [callPath("create"), jsonRequest({ arguments: {} })],
    ] as const)
      await expectProblem(await send(path, init), {
        status: 501,
        code: "capability-not-supported",
      });
    await expectProblem(await send("a?revision=r"), {
      status: 400,
      code: "invalid-parameter",
    });
  });
});

describe("discovery", () => {
  it("describes the scope as JSON, with its identity, changes and authentication", async () => {
    const descriptor = z
      .looseObject({})
      .parse(await (await open().send("", accepting(JSON_TYPE))).json());
    expect(descriptor).toStrictEqual({
      version: PROTOCOL_VERSION,
      scope: store.scope,
    });
    const guarded = serve({
      store,
      about: "A *scope*.",
      authorize: authorizeBearer(digestBearer(TOKEN)),
    });
    expect(
      await (await guarded.send("", accepting(JSON_TYPE))).json(),
    ).toMatchObject({
      about: "A *scope*.",
      authentication: { methods: [{ scheme: "Bearer", flow: "manual" }] },
    });
  });

  it("describes itself alike to every caller, and links nothing", async () => {
    const guarded = serve({
      store,
      authorize: authorizeBearer(digestBearer(TOKEN)),
    });
    const anonymous = await guarded.send("");
    expect(anonymous.headers.get("content-type")).toBe(MARKDOWN_TYPE);
    const text = await anonymous.text();
    expect(frontMatterOf(text)).toMatchObject({ scope: store.scope });
    expect(text).not.toContain("](");
    const admitted = await guarded.send("", {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(await admitted.text()).toBe(text);
  });

  it("indexes the installed types and operations as Markdown, JSON or JSON Lines", async () => {
    const { send } = open();
    const types = await (await send("-/types")).text();
    expect(types).toMatch(/^# Types\n\n/mu);
    expect(types).toContain(
      `- [Ticket](${SCOPE_URL}sys/packages/acme/Ticket) — `,
    );
    const operations = await bodyOf(
      await send("-/operations", accepting(JSON_TYPE)),
      rows,
    );
    expect(operations.map(({ id }) => id.id)).toContain(
      "sys/packages/acme/updateTask",
    );
    expect(operations.every(({ type }) => type === "Operation")).toBe(true);
    expect(
      await linesOf(
        await send("-/types", accepting(JSONL_TYPE)),
        resourceSchema,
      ),
    ).toHaveLength(
      store.descriptors.filter(({ type }) => type === "BeadType").length,
    );
  });

  it("renders the capabilities document for a reader", async () => {
    const text = await (await open().send("-/capabilities")).text();
    expect(text).toMatch(/^# Capabilities\n/mu);
    expect(text).toContain("- Revisions (limit up to 200)");
    expect(text).toContain("- Changes (SSE supported, tracing supported)");
  });
});

describe("reading", () => {
  it("shows a body as Markdown by default and the envelope as JSON", async () => {
    const { send } = open();
    const markdown = await send("a");
    const text = await markdown.text();
    expect(frontMatterOf(text)).toMatchObject({
      type: "Saga",
      title: "Saga a",
      $bdp: { id: { id: "a" }, bodyProperty: "notes" },
    });
    expect(text.endsWith("\n---\nSome *notes*.")).toBe(true);
    expect({
      type: markdown.headers.get("content-type"),
      link: markdown.headers.get("link"),
      vary: markdown.headers.get("vary"),
    }).toStrictEqual({
      type: MARKDOWN_TYPE,
      link: `<${SCOPE_URL}>; rel="service"`,
      vary: "Accept, BDP-Version, BDP-Request-Metadata",
    });
    const json = await bodyOf(
      await send("a", accepting(JSON_TYPE)),
      resourceSchema,
    );
    expect(json).toMatchObject({ id: { id: "a" }, type: "Saga" });
  });

  it("validates a document by its exact bytes", async () => {
    const { send } = open();
    const first = await send("a", accepting(JSON_TYPE));
    const etag = first.headers.get("etag") ?? "";
    expect(etag).toMatch(/^"[\w-]{43}"$/u);
    for (const condition of [etag, `W/${etag}`, `"x", ${etag}`, "*"]) {
      const again = await send("a", {
        headers: { accept: JSON_TYPE, "if-none-match": condition },
      });
      expect({
        condition,
        status: again.status,
        body: await again.text(),
      }).toStrictEqual({
        condition,
        status: 304,
        body: "",
      });
    }
    const markdown = await send("a", { headers: { "if-none-match": etag } });
    expect(markdown.status).toBe(200);
  });

  it("projects a selection, keeping the ID and type", async () => {
    const select = encodeURIComponent(
      JSON.stringify({ include: ["/body/title"] }),
    );
    expect(
      await (
        await open().send(`a?select=${select}`, accepting(JSON_TYPE))
      ).json(),
    ).toStrictEqual({
      id: { id: "a", rev: ANY_STRING },
      type: "Saga",
      body: { title: "Saga a" },
    });
    for (const selector of ['{"expand":"owner"}', "[", '{"include":["x"]}'])
      await expectProblem(
        await open().send(
          `a?select=${encodeURIComponent(selector)}`,
          accepting(JSON_TYPE),
        ),
        { status: 400, code: "invalid-parameter" },
      );
  });

  it("expands the references a selection names, one hop and in place", async () => {
    const ticket = (id: string, body: object) =>
      core(store, "create", {
        type: "Ticket",
        body: { title: id, ...body },
        requestedId: { kind: "exact", value: id },
      });
    valueOf(await ticket("expand/near", { epic: { id: "a" } }));
    valueOf(
      await ticket("expand/from", {
        epic: { id: "a" },
        seeAlso: { id: "missing" },
        blocks: [{ target: { id: "expand/near" }, reason: "first" }],
      }),
    );
    const read = async (selector: object): Promise<unknown> =>
      (
        await open().send(
          `expand/from?select=${encodeURIComponent(JSON.stringify(selector))}`,
          accepting(JSON_TYPE),
        )
      ).json();
    expect(
      await read({ expand: ["epic", "seeAlso", "blocks", "title"] }),
    ).toMatchObject({
      body: {
        title: "expand/from",
        epic: { id: { id: "a" }, body: { title: "Saga a" } },
        // What cannot be read stays a reference.
        seeAlso: { id: "missing" },
        blocks: [
          {
            target: { id: { id: "expand/near" }, body: { epic: { id: "a" } } },
            reason: "first",
          },
        ],
      },
    });
    expect(
      await read({ expand: ["epic"], include: ["/body/epic/body/title"] }),
    ).toStrictEqual({
      id: { id: "expand/from", rev: ANY_STRING },
      type: "Ticket",
      body: { epic: { body: { title: "Saga a" } } },
    });
    for (const id of ["expand/from", "expand/near"])
      valueOf(await core(store, "delete", { target: { id } }));
  });

  it("pins a revision and continues a history through its link", async () => {
    const { send } = open();
    const first = await send("d/-/revisions?limit=1");
    expect(first.headers.get("cache-control")).toBe("no-store");
    expect(first.headers.get("etag")).toBeNull();
    const [created] = await bodyOf(first, rows);
    const next = nextOf(first) ?? "";
    expect(next).toMatch(/\/d\/-\/revisions\?(?=.*\blimit=1\b).*\bafter=/u);
    const second = await send(next);
    expect(nextOf(second)).toBeUndefined();
    const [renamed] = await bodyOf(second, rows);
    expect([created?.body, renamed?.body]).toMatchObject([
      { title: "Saga d" },
      { title: "Renamed" },
    ]);
    const pinned = await bodyOf(
      await send(
        `d?revision=${encodeURIComponent(String(created?.id.rev))}`,
        accepting(JSON_TYPE),
      ),
      resourceSchema,
    );
    expect(pinned).toStrictEqual(created);
    await expectProblem(await send("d?revision=missing"), {
      status: 404,
      code: "resource-not-found",
    });
  });

  it("lists the first so many current resources, or all, in each format", async () => {
    const { send } = open();
    const ids = (resources: ReadonlyArray<{ id: { id: string } }>) =>
      resources.map(({ id }) => id.id);
    const list = (query: string, type = JSON_TYPE) =>
      send(`-/list${query}`, accepting(type));
    expect(ids(await bodyOf(await list("?limit=2"), rows))).toStrictEqual([
      "a",
      "b/c",
    ]);
    // Zero asks for every one, as leaving it out does.
    for (const query of ["", "?limit=0"])
      expect(
        ids(await linesOf(await list(query, JSONL_TYPE), resourceSchema)),
      ).toStrictEqual(["a", "b/c", "d"]);
    const markdown = await list("?limit=1", "text/markdown");
    expect(await markdown.text()).toContain(`[Saga a](${SCOPE_URL}a)`);
  });

  it("answers a retired resource as retired", async () => {
    valueOf(
      await core(store, "create", {
        type: "my/note",
        body: {},
        requestedId: { kind: "exact", value: "retired" },
      }),
    );
    valueOf(await core(store, "delete", { target: { id: "retired" } }));
    await expectProblem(await open().send("retired"), {
      status: 410,
      code: "resource-retired",
    });
  });
});

describe("calling an operation", () => {
  const create = (id: string, extra: object = {}) =>
    jsonRequest({
      arguments: {
        type: "my/note",
        body: { n: 1 },
        requestedId: { kind: "exact", value: id },
      },
      ...extra,
    });

  it("replies with the outcome, and replays it whole under its key", async () => {
    const { send } = open();
    const first = await send(
      callPath("create"),
      create("called", { idempotencyKey: "k-1" }),
    );
    expect(first.headers.get("cache-control")).toBe("no-store");
    const reply = await bodyOf(first, replySchema);
    expect(reply).toMatchObject({
      outcome: { kind: "success", value: { id: { id: "called" } } },
      transaction: ANY_STRING,
    });
    expect(
      await bodyOf(
        await send(
          callPath("create"),
          create("called", { idempotencyKey: "k-1" }),
        ),
        replySchema,
      ),
    ).toStrictEqual(reply);
    await expectProblem(
      await send(
        callPath("create"),
        create("other", { idempotencyKey: "k-1" }),
      ),
      { status: 400, code: "invalid-parameter" },
    );
  });

  it("answers a fault of a Call that ran with its problem's status and a Reply", async () => {
    const reply = await open().send(callPath("create"), create("a"));
    expect(reply.status).toBe(409);
    expect(await bodyOf(reply, replySchema)).toMatchObject({
      outcome: {
        kind: "fault",
        problem: { code: "identity-taken", status: 409 },
      },
    });
  });

  it.each([
    ["a body that is not JSON", "{", 400, "malformed-request"],
    [
      "a repeated member",
      '{"arguments":{},"arguments":{}}',
      400,
      "malformed-request",
    ],
    [
      "a repeated metadata member",
      '{"arguments":{},"metadata":{"a":1,"a":2}}',
      400,
      "invalid-parameter",
    ],
    [
      "the reserved output mode",
      '{"arguments":{},"metadata":{"OutputMode":"x"}}',
      400,
      "invalid-parameter",
    ],
    [
      "an unknown member",
      '{"arguments":{},"extra":1}',
      400,
      "malformed-request",
    ],
    [
      "a malformed key",
      '{"arguments":{},"idempotencyKey":"a b"}',
      400,
      "malformed-request",
    ],
  ])("refuses %s before anything runs", async (_name, body, status, code) => {
    await expectProblem(
      await open().send(callPath("create"), {
        method: "POST",
        headers: { "content-type": JSON_TYPE },
        body,
      }),
      { status, code },
    );
  });

  it.each([
    ["without upsert", {}],
    ["beside a revision guard", { upsert: true, ifRevision: "r" }],
    ["beside a precondition", { upsert: true, precondition: [] }],
  ])(
    "refuses ifAbsent %s before dispatch, as no update admits it",
    async (_name, guards) => {
      await expectProblem(
        await open().send(callPath("update"), {
          method: "POST",
          headers: { "content-type": JSON_TYPE },
          body: JSON.stringify({
            arguments: {
              target: { id: "absent/guarded" },
              type: "my/note",
              body: { kind: "replace", value: {} },
              ifAbsent: true,
              ...guards,
            },
          }),
        }),
        { status: 400, code: "invalid-parameter" },
      );
    },
  );

  it("refuses a body it cannot read or a format it cannot deliver", async () => {
    const { send } = open();
    await expectProblem(
      await send(callPath("create"), {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: "{}",
      }),
      { status: 415, code: "unsupported-media-type" },
    );
    await expectProblem(
      await send(callPath("create"), {
        ...create("x"),
        headers: { "content-type": JSON_TYPE, accept: "text/csv" },
      }),
      { status: 406, code: "not-acceptable" },
    );
    await expectProblem(
      await send(callPath("create"), {
        method: "POST",
        headers: { "content-type": JSONL_TYPE },
        body: '{"arguments":{}}\n1\n',
      }),
      // Create takes no sequence, so JSON Lines is no format of it.
      { status: 415, code: "unsupported-media-type" },
    );
    await expectProblem(
      await send(callPath("export"), jsonRequest({ arguments: {} })),
      {
        status: 404,
        code: "resource-not-found",
      },
    );
    await expectProblem(
      await send(
        "sys/packages/core/none/-/call",
        jsonRequest({ arguments: {} }),
      ),
      {
        status: 404,
        code: "resource-not-found",
      },
    );
  });

  it("presents a success as Markdown, or streams its items alone", async () => {
    const { send } = open();
    const list = (accept: string) =>
      send(callPath("list"), {
        method: "POST",
        headers: { "content-type": JSON_TYPE, accept },
        body: JSON.stringify({
          arguments: {
            where: [{ kind: "is-type", type: { type: "Saga" } }],
            limit: 2,
          },
        }),
      });
    const markdown = await list("text/markdown");
    expect(markdown.headers.get("content-type")).toBe(MARKDOWN_TYPE);
    expect((await markdown.text()).split("\n---\n\n")[1]).toBe(
      `- [Saga a](${SCOPE_URL}a)\n- [Saga b\\/c](${SCOPE_URL}b/c)\n`,
    );
    const jsonl = await linesOf(await list(JSONL_TYPE), resourceSchema);
    expect(jsonl.map(({ id }) => id.id)).toStrictEqual(["a", "b/c"]);
    const sse = await (await list("text/event-stream")).text();
    expect(sse).toMatch(/^data: .+\n\ndata: .+\n\n$/u);
  });

  it("fails a stream at an item that would read as its terminal error", async () => {
    const marked = { $bdp: "urn:bdp:stream:error" };
    const [engine] = storageEngines;
    const echoing = await (engine ?? never()).open({
      packages: [
        acmePackage({
          definition: {
            operations: {
              emit: {
                success: { type: "stream", items: { type: "any" } },
                safe: true,
              },
            },
          },
          operations: {
            emit: {
              prepare: () =>
                ok(() =>
                  Promise.resolve(succeed([1, { nested: marked }, marked, 2])),
                ),
            },
          },
        }),
      ],
    });
    try {
      const { send } = serve({ store: echoing });
      const emit = (accept: string) =>
        send("sys/packages/acme/emit/-/call", {
          method: "POST",
          headers: { "content-type": JSON_TYPE, accept },
          body: '{"arguments":{}}',
        });
      const failure = {
        ...marked,
        outcome: { kind: "fault", problem: { status: 406 } },
      };
      const lines = await linesOf(await emit(JSONL_TYPE), z.unknown());
      expect(lines).toHaveLength(3);
      expect(lines).toMatchObject([1, { nested: marked }, failure]);
      const events = (await (await emit("text/event-stream")).text()).split(
        "\n\n",
      );
      expect(events.at(-1)).toBe("");
      const [name = "", data = ""] = (events.at(-2) ?? "").split("\ndata: ");
      expect(name).toBe("event: failure");
      expect(jsonOf(data, z.unknown())).toMatchObject(failure);
      expect(events).toHaveLength(4);
      // What failed is no document to keep, or to validate against.
      const read = await send("sys/packages/acme/emit/-/call", {
        headers: { accept: JSONL_TYPE },
      });
      expect(read.headers.get("cache-control")).toBe("no-store");
      expect(read.headers.has("etag")).toBe(false);
      // A stream may stay open, so only a page of it is ever a whole document.
      await expectProblem(await emit(JSON_TYPE), {
        status: 406,
        code: "not-acceptable",
      });
    } finally {
      await echoing.close();
    }
  });

  it("finds a rare match on the first page however small the page", async () => {
    const [engine] = storageEngines;
    const sparse = await (engine ?? never()).open({});
    try {
      const { send } = serve({ store: sparse });
      const createAs = async (id: string, type: string) =>
        valueOf(
          await core(sparse, "create", {
            type,
            body: {},
            requestedId: { kind: "exact", value: id },
          }),
        );
      for (let index = 0; index < 60; index++)
        await createAs(`a/${String(index)}`, "note");
      await createAs("b", "rare");
      const page = await bodyOf(
        await send("-/list?type=rare&bdp-page-size=1", {
          headers: { accept: PAGE_TYPE },
        }),
        z.looseObject({ items: z.array(resourceSchema) }),
      );
      expect(page.items.map(({ id }) => id.id)).toStrictEqual(["b"]);
    } finally {
      await sparse.close();
    }
  });

  it("continues a page only for the caller it was given to", async () => {
    const other = bearerTokenSchema.parse(`${TOKEN}-other`);
    const { send } = serve({
      store,
      authorize: (request) =>
        authorizeBearer(digestBearer(TOKEN))(request) === undefined ?
          undefined
        : authorizeBearer(digestBearer(other))(request),
    });
    const as = (token: string) => ({
      headers: { authorization: `Bearer ${token}`, accept: PAGE_TYPE },
    });
    const first = await bodyOf(
      await send("-/types?bdp-page-size=1", as(TOKEN)),
      z.looseObject({ next: z.string() }),
    );
    expect((await send(first.next, as(TOKEN))).status).toBe(200);
    await expectProblem(await send(first.next, as(other)), {
      status: 403,
      code: "forbidden",
    });
    expect((await send(first.next)).status).toBe(401);
  });

  it("binds the lines after the first to the one sequence parameter", async () => {
    const [engine] = storageEngines;
    const counting = await (engine ?? never()).open({
      packages: [
        acmePackage({
          definition: {
            operations: {
              tally: {
                parameters: {
                  lines: { type: "sequence", items: { type: "string" } },
                },
                success: { type: "integer" },
              },
            },
          },
          operations: {
            tally: {
              prepare: ({ arguments: { lines: sent } }) =>
                ok(() =>
                  Promise.resolve(
                    succeed(Array.isArray(sent) ? sent.length : -1),
                  ),
                ),
            },
          },
        }),
      ],
    });
    try {
      const { send } = serve({ store: counting });
      const upload = (body: string) =>
        send("sys/packages/acme/tally/-/call", {
          method: "POST",
          headers: { "content-type": JSONL_TYPE, accept: JSON_TYPE },
          body,
        });
      expect(
        await bodyOf(await upload('{"arguments":{}}\n"a"\n"b"\n'), replySchema),
      ).toMatchObject({ outcome: { kind: "success", value: 2 } });
      for (const body of [
        '{"arguments":{"lines":[]}}\n"a"\n',
        '{"arguments":{}}\n{"a":1,"a":2}\n',
        '{"arguments":{}}\n"a"',
      ])
        await expectProblem(await upload(body), {
          status: 400,
          code: "malformed-request",
        });
    } finally {
      await counting.close();
    }
  });
});

describe("transfer", () => {
  it("streams a whole backup that imports into another scope", async () => {
    const { send } = open();
    const backup = await send("-/export?history=true");
    expect(backup.headers.get("cache-control")).toBe("no-store");
    const text = await backup.text();
    const records = text
      .slice(0, -1)
      .split("\n")
      .map((line) => jsonOf(line, z.looseObject({})));
    expect(records[0]).toMatchObject({
      kind: "export-begin",
      scope: SCOPE_URL,
      history: true,
    });
    expect(records.at(-1)).toStrictEqual({
      kind: "export-end",
      count: records.length - 2,
    });
    const [engine] = storageEngines;
    const target = await (engine ?? never()).open({
      packages: [trackerPackage()],
    });
    try {
      const into = serve({ store: target });
      const imported = await into.send("-/import", {
        method: "POST",
        headers: { "content-type": JSONL_TYPE, accept: JSON_TYPE },
        body: text,
      });
      expect(await bodyOf(imported, importReportSchema)).toMatchObject({
        imported: records.length - 2,
        conflicts: [],
      });
      // The opening names each scope's own cut. Every record is the same.
      const restored = await (await into.send("-/export?history=true")).text();
      expect(restored.split("\n").slice(1)).toStrictEqual(
        text.split("\n").slice(1),
      );
    } finally {
      await target.close();
    }
  });

  it("buffers a limited segment behind a link to the rest", async () => {
    const { send } = open();
    const first = await send("-/export?limit=2");
    const firstLines = await linesOf(first, z.unknown());
    expect(firstLines).toHaveLength(3);
    const next = nextOf(first) ?? "";
    expect(next).toMatch(/-\/export\?limit=2&after=/u);
    let rest: unknown[] = [];
    for (let url: string | undefined = next; url !== undefined;) {
      const segment = await send(url);
      rest = [...rest, ...(await linesOf(segment, z.unknown()))];
      url = nextOf(segment);
    }
    expect(rest.at(-1)).toMatchObject({ kind: "export-end" });
  });

  it.each([
    ["no opening", '{"kind":"export-end","count":0}\n', "invalid-parameter"],
    [
      "a miscount",
      '{"kind":"export-begin","scope":"https://x.example/","cursor":"c"}\n{"kind":"export-end","count":1}\n',
    ],
    ["an unended line", '{"kind":"export-begin"}'],
    ["a blank line", "\n"],
  ])(
    "refuses a backup with %s",
    async (_name, body, code = "malformed-request") => {
      await expectProblem(
        await open().send("-/import", {
          method: "POST",
          headers: { "content-type": JSONL_TYPE },
          body,
        }),
        { status: 400, code },
      );
    },
  );
});

describe("the change log", () => {
  it("delivers JSON Lines through its head, and events with IDs over SSE", async () => {
    const { send } = open();
    const all = await linesOf(await send("-/changes"), changeEventSchema);
    expect(all.map(({ ordinal }) => ordinal)).toStrictEqual(
      all.map((_, index) => index + 1),
    );
    const epoch = all[0]?.epoch ?? "";
    const tail = await linesOf(
      await send(`-/changes?epoch=${epoch}&after=${String(all.length - 1)}`),
      changeEventSchema,
    );
    expect(tail).toStrictEqual(all.slice(-1));
    const sse = await send("-/changes?limit=2", {
      headers: { accept: "text/event-stream", "last-event-id": `${epoch}:1` },
    });
    expect(sse.headers.get("bdp-change-epoch")).toBe(epoch);
    expect(sse.headers.get("content-type")).toBe("text/event-stream");
    expect(await sse.text()).toMatch(
      /^: keepalive\n\nid: [\w-]+:2\ndata: .+\n\nid: [\w-]+:3\ndata: .+\n\n$/u,
    );
    await expectProblem(await send("-/changes", accepting(JSON_TYPE)), {
      status: 406,
      code: "not-acceptable",
    });
    await expectProblem(await send("-/changes?after=x"), {
      status: 400,
      code: "invalid-parameter",
    });
  });
});

describe("faults", () => {
  const failing = (error: Error) =>
    serve({ store: { ...store, get: () => Promise.reject(error) } });

  it("answers its own fault as a plain problem and reports it with a cause", async () => {
    const { send, faults } = failing(new AppError("internal", "store closed"));
    const response = await send("a");
    expect(response.status).toBe(500);
    expect(await response.json()).toStrictEqual({
      type: "about:blank",
      title: "Internal Server Error",
      status: 500,
    });
    expect(faults).toMatchObject([{ cause: A_CAUSE }]);
    expect(
      [...response.headers.keys()].filter((name) => name.startsWith("bdp-")),
    ).toStrictEqual(["bdp-version"]);
  });

  it("answers an upstream fault as upstream-failure", async () => {
    const { send, faults } = failing(new UpstreamError("database", "gone"));
    await expectProblem(await send("a"), {
      status: 502,
      code: "upstream-failure",
    });
    expect(faults).toHaveLength(1);
  });

  it("asks a caller to retry a scope that is briefly unavailable", async () => {
    const { send } = serve({
      store: {
        ...store,
        get: () => Promise.resolve(err({ code: "temporarily-unavailable" })),
      },
    });
    const response = await send("a");
    expect(response.headers.get("retry-after")).toBe("5");
    await expectProblem(response, {
      status: 503,
      code: "temporarily-unavailable",
    });
  });
});
