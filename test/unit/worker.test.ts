import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  changeEventSchema,
  deleteResultSchema,
  resourceRefSchema,
  resourceSchema,
} from "../../src/contracts.ts";
import { requireDefined } from "../../src/result.ts";
import {
  bodyOf,
  expectProblem,
  pageOf,
  pageSchema,
} from "./conformance-wire.ts";
import {
  createScopeRuntime,
  expectReplyHeaders,
  listenDuringSuite,
  nodeFetch,
  putNote,
  schemaDamage,
  type ScopeSettings,
  withRuntime,
} from "./worker-runtime.ts";

const SERVICE_URL = "https://scope.example.test/bdp/";
const TOKEN = "scope-test-token-0123456789abcdefghij";
const VENDORED_OPENAPI = readFileSync(
  new URL("../../conformance/upstream/core.openapi.json", import.meta.url),
  "utf8",
);
const changePageSchema = pageOf(changeEventSchema).required({
  cursor: true,
  head: true,
});
const TRACED_CAUSE = "traced-cause";
const traced = { "BDP-Cause": TRACED_CAUSE };

const transactionOf = (response: Response): string =>
  requireDefined(
    response.headers.get("BDP-Transaction") ?? undefined,
    "BDP-Transaction missing",
  );

describe("standalone Worker", () => {
  describe("with bearer-token authentication", () => {
    const runtime = listenDuringSuite(
      createScopeRuntime({
        serviceUrl: SERVICE_URL,
        authentication: "bearer-token",
        token: TOKEN,
      }),
    );
    // Every request takes the deployed path through the Worker's fetch handler.
    const anonymous = nodeFetch(runtime.fetch);
    const send = (path: string, init?: RequestInit): Promise<Response> =>
      nodeFetch(runtime.fetch, TOKEN)(new URL(path, SERVICE_URL).href, init);

    it("serves its one scope at the service URL to the configured token only", async () => {
      for (const refusedToken of [undefined, "another-token"]) {
        const refused = await nodeFetch(
          runtime.fetch,
          refusedToken,
        )(`${SERVICE_URL}-/enumerate`);
        expect(refused.headers.get("www-authenticate")).toBe("Bearer");
        await expectProblem(refused, { status: 401, code: "unauthenticated" });
      }
      // Discovery and the capabilities document answer without credentials.
      for (const path of ["", "sys/capabilities"])
        expect((await anonymous(`${SERVICE_URL}${path}`)).status).toBe(200);
      const discovery = await send("");
      expect(discovery.status).toBe(200);
      expect(
        await bodyOf(discovery, z.looseObject({ base: z.string() })),
      ).toMatchObject({ base: SERVICE_URL });
      const openapi = await send("bdp/openapi");
      expect(openapi.status).toBe(200);
      expect(await openapi.text()).toBe(VENDORED_OPENAPI);
    });

    it("answers every reply kind with CORS, the caller's cause and a strong, untransformed ETag", async () => {
      const read = await send("sys/capabilities", {
        headers: { ...traced, "accept-encoding": "gzip, br" },
      });
      const { id } = await bodyOf(read.clone(), resourceSchema);
      expect(read.headers.get("etag")).toBe(`"${String(id.rev)}"`);
      for (const [label, reply, status] of [
        ["read", read, 200],
        ["absent", await send("edge/absent", { headers: traced }), 404],
        [
          "anonymous",
          await anonymous(`${SERVICE_URL}sys/changes`, { headers: traced }),
          401,
        ],
        [
          "preflight",
          await anonymous(SERVICE_URL, { method: "OPTIONS", headers: traced }),
          204,
        ],
      ] as const) {
        expect({ label, status: reply.status }).toStrictEqual({
          label,
          status,
        });
        expectReplyHeaders(reply, { cause: TRACED_CAUSE, label });
      }
    });

    it("resumes a feed and create replay after its object is evicted, retaining every pinned revision", async () => {
      const id = "replay/example";
      const create = (body: unknown): RequestInit => ({
        method: "POST",
        headers: {
          "content-type": "application/json",
          "Idempotency-Key": "retry-this",
          "BDP-Cause": "first-write",
        },
        body: JSON.stringify({
          type: "example/note",
          body,
          requestedId: { kind: "exact", value: id },
        }),
      });
      const created = await send("-/create", create({ original: true }));
      expect(created.status).toBe(201);
      const original = await bodyOf(created, resourceRefSchema);
      const oldRevision = requireDefined(original.rev, "Original revision");
      let feed = await bodyOf(
        await send("sys/changes/-/pull?from=0"),
        changePageSchema,
      );
      while (!feed.head)
        feed = await bodyOf(
          await send(
            `sys/changes/-/pull?after=${encodeURIComponent(feed.cursor)}`,
          ),
          changePageSchema,
        );

      await runtime
        .getWorker()
        .evictDurableObject("BdpScope", { name: "scope" });

      const replay = await send("-/create", create("ignored replay payload"));
      expect(await bodyOf(replay, resourceRefSchema)).toStrictEqual(original);
      const removed = await send(id, {
        method: "DELETE",
        headers: { "BDP-Cause": "retirement" },
      });
      expect(removed.status).toBe(200);
      const transaction = transactionOf(removed);
      const retired = await bodyOf(removed, deleteResultSchema);
      const tombstone = requireDefined(retired.rev, "Tombstone revision");
      expect(
        await bodyOf(await send(id, { method: "DELETE" }), deleteResultSchema),
      ).toStrictEqual(retired);

      await expectProblem(await send(id), {
        status: 410,
        code: "resource-erased",
      });
      const pinned = await send(`${id}?revision=${oldRevision}`);
      expect((await bodyOf(pinned, resourceSchema)).body).toStrictEqual({
        original: true,
      });
      const retirement = await send(`${id}?revision=${tombstone}`);
      expect(await bodyOf(retirement, resourceSchema)).toMatchObject({
        retired: true,
        body: null,
      });
      const resumed = await send(
        `sys/changes/-/pull?after=${encodeURIComponent(feed.cursor)}`,
      );
      expect((await bodyOf(resumed, changePageSchema)).items).toMatchObject([
        {
          kind: "deleted",
          transaction,
          cause: "retirement",
          subject: { id, rev: tombstone },
          provenance: { previousRevision: oldRevision },
        },
      ]);
      const history = await bodyOf(await send(`${id}/-/revisions`), pageSchema);
      expect(history.items.map((item) => item.id.rev)).toStrictEqual([
        oldRevision,
        tombstone,
      ]);
    });
  });

  describe("without authentication", () => {
    const runtime = listenDuringSuite(
      createScopeRuntime({
        serviceUrl: SERVICE_URL,
        authentication: "unauthenticated",
      }),
    );
    const anonymous = nodeFetch(runtime.fetch);

    it("serves its scope to any client", async () => {
      const note = `${SERVICE_URL}open/note`;
      expect((await anonymous(note, putNote({ open: true }))).status).toBe(200);
      const read = await anonymous(note);
      expect((await bodyOf(read, resourceSchema)).body).toStrictEqual({
        open: true,
      });
    });

    it("answers 503 while its scope cannot open, still answers preflights, and opens it once repaired", async () => {
      const kept = `${SERVICE_URL}kept`;
      expect((await anonymous(kept, putNote({ kept: true }))).status).toBe(200);
      const schema = await schemaDamage(runtime, {
        className: "BdpScope",
        name: "scope",
      });
      await schema.damage();

      // Each request retries the open, so each is answered 503 on its own.
      for (const attempt of ["first", "second"]) {
        const cause = `while-failed-${attempt}`;
        const reply = await anonymous(kept, {
          headers: { "BDP-Cause": cause },
        });
        expect(reply.headers.get("retry-after")).toBe("5");
        expectReplyHeaders(reply, { cause });
        await expectProblem(reply, {
          status: 503,
          code: "temporarily-unavailable",
        });
      }
      const preflight = await anonymous(SERVICE_URL, { method: "OPTIONS" });
      expect(preflight.status).toBe(204);

      await schema.repair();
      const recovered = await anonymous(kept);
      expect((await bodyOf(recovered, resourceSchema)).body).toStrictEqual({
        kept: true,
      });
    });
  });

  // Each setting the scope cannot honor is refused, never ignored.
  it.each<[string, Omit<ScopeSettings, "serviceUrl">]>([
    [
      "a token that is not a bearer token",
      { authentication: "bearer-token", token: "not a bearer token" },
    ],
    [
      "a bearer-token scope without a token",
      { authentication: "bearer-token" },
    ],
    [
      "a token on an unauthenticated scope",
      { authentication: "unauthenticated", token: TOKEN },
    ],
    ["an unknown authentication", { authentication: "basic", token: TOKEN }],
    [
      "a token shorter than 32 characters",
      { authentication: "bearer-token", token: "short-but-valid-b64token" },
    ],
  ])("answers a 500 problem without detail for %s", async (_case, settings) => {
    await withRuntime(
      createScopeRuntime({ serviceUrl: SERVICE_URL, ...settings }),
      async (runtime) => {
        const response = await nodeFetch(runtime.fetch, settings.token)(
          SERVICE_URL,
          { headers: { "BDP-Cause": "misconfigured" } },
        );
        expect(response.status).toBe(500);
        expectReplyHeaders(response, { cause: "misconfigured" });
        expect(await response.json()).toStrictEqual({
          type: "about:blank",
          title: "Internal Server Error",
          status: 500,
        });
      },
    );
  });
});
