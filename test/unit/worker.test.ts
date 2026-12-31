import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  LIMITS,
  PROTOCOL_VERSION,
  resourceSchema,
} from "../../src/contracts.ts";
import { replySchema } from "../../src/contracts/calls.ts";
import { changeEventSchema } from "../../src/contracts/transfer.ts";
import { requireDefined } from "../../src/result.ts";
import {
  bodyOf,
  expectProblem,
  JSON_TYPE,
  JSONL_TYPE,
  linesOf,
} from "./http-fixture.ts";
import {
  CREATE_PATH,
  createNote,
  createScopeRuntime,
  expectReplyHeaders,
  listenDuringSuite,
  nodeFetch,
  schemaDamage,
  type ScopeSettings,
  withRuntime,
} from "./worker-runtime.ts";

const SERVICE_URL = "https://scope.example.test/bdp/";
const TOKEN = "scope-test-token-0123456789abcdefghij";
const JSON_ACCEPT = { headers: { accept: "application/json" } };
const rows = z.array(resourceSchema);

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
        )(`${SERVICE_URL}-/list`);
        expect(refused.headers.get("www-authenticate")).toMatch(/^Bearer/u);
        await expectProblem(refused, { status: 401, code: "unauthenticated" });
      }
      // The descriptor answers without credentials, and names how to bring one.
      const root = await anonymous(SERVICE_URL, JSON_ACCEPT);
      expect(await root.json()).toMatchObject({
        version: PROTOCOL_VERSION,
        authentication: { methods: [{ scheme: "Bearer", flow: "manual" }] },
      });
      expect((await send("-/capabilities")).status).toBe(200);
    });

    it("answers every reply kind with CORS and a strong, untransformed ETag", async () => {
      const read = await send("-/capabilities", {
        headers: { "accept-encoding": "gzip, br" },
      });
      expect(read.headers.get("etag")).toMatch(/^"[\w-]{43}"$/u);
      for (const [label, reply, status] of [
        ["read", read, 200],
        ["absent", await send("edge/absent"), 404],
        ["anonymous", await anonymous(`${SERVICE_URL}-/changes`), 401],
        ["preflight", await anonymous(SERVICE_URL, { method: "OPTIONS" }), 204],
      ] as const) {
        expect({ label, status: reply.status }).toStrictEqual({
          label,
          status,
        });
        expectReplyHeaders(reply, label);
      }
    });

    it("replays a keyed Call and resumes its log after its object is evicted, keeping every revision", async () => {
      const id = "replay/example";
      const created = await bodyOf(
        await send(
          CREATE_PATH,
          createNote(id, { original: true }, { idempotencyKey: "retry-this" }),
        ),
        replySchema,
      );
      expect(created.outcome).toMatchObject({
        kind: "success",
        value: { id: { id } },
      });
      const { epoch, ordinal: head } = requireDefined(
        (await linesOf(await send("-/changes"), changeEventSchema)).at(-1),
        "The create left no change",
      );

      await runtime
        .getWorker()
        .evictDurableObject("BdpScope", { name: "scope" });

      expect(
        await bodyOf(
          await send(
            CREATE_PATH,
            createNote(
              id,
              { original: true },
              { idempotencyKey: "retry-this" },
            ),
          ),
          replySchema,
        ),
      ).toStrictEqual(created);
      const removed = await bodyOf(
        await send("sys/packages/core/delete/-/call", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ arguments: { target: { id } } }),
        }),
        replySchema,
      );
      expect(removed.outcome.kind).toBe("success");
      await expectProblem(await send(id), {
        status: 410,
        code: "resource-retired",
      });
      const history = await bodyOf(await send(`${id}/-/revisions`), rows);
      expect(history.map(({ body }) => body)).toStrictEqual([
        { original: true },
        null,
      ]);
      const pinned = await send(
        `${id}?revision=${encodeURIComponent(String(history[0]?.id.rev))}`,
        JSON_ACCEPT,
      );
      expect((await bodyOf(pinned, resourceSchema)).body).toStrictEqual({
        original: true,
      });
      const resumed = await linesOf(
        await send(`-/changes?epoch=${epoch}&after=${String(head)}`),
        changeEventSchema,
      );
      expect(resumed.map(({ kind }) => kind)).toStrictEqual([
        "call-enter",
        "deleted",
        "call-leave",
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

    it("takes a record as large as its rows allow and refuses a larger one", async () => {
      const source = async (id: string, text: string) => {
        const file = await anonymous(`${SERVICE_URL}-/export`);
        const [opening = ""] = (await file.text()).split("\n");
        return anonymous(`${SERVICE_URL}-/import?conflict=skip`, {
          method: "POST",
          headers: {
            "content-type": JSONL_TYPE,
            accept: JSON_TYPE,
          },
          body: [
            opening,
            JSON.stringify({ id: { id }, type: "note", body: { text } }),
            JSON.stringify({ kind: "export-end", count: 1 }),
          ]
            .map((line) => `${line}\n`)
            .join(""),
        });
      };
      const fits = LIMITS.recordBytes - 1000;
      const quoted = await source("quoted", '"'.repeat(fits / 4));
      expect(await quoted.json()).toMatchObject({ imported: 1, skipped: 0 });
      const whole = await source("whole", "x".repeat(fits));
      expect(await whole.json()).toMatchObject({ imported: 1, skipped: 0 });
      const larger = await source("larger", "x".repeat(LIMITS.recordBytes));
      expect(await larger.json()).toMatchObject({ imported: 0, skipped: 1 });
    });

    it("serves its scope to any client", async () => {
      const created = await anonymous(
        `${SERVICE_URL}${CREATE_PATH}`,
        createNote("open/note", { open: true }),
      );
      expect(created.status).toBe(200);
      const read = await anonymous(`${SERVICE_URL}open/note`, JSON_ACCEPT);
      expect(read.headers.get("cache-control")).not.toMatch(/private/u);
      expect((await bodyOf(read, resourceSchema)).body).toStrictEqual({
        open: true,
      });
    });

    it("answers 503 while its scope cannot open, still answers preflights, and opens it once repaired", async () => {
      const kept = `${SERVICE_URL}kept`;
      expect(
        (
          await anonymous(
            `${SERVICE_URL}${CREATE_PATH}`,
            createNote("kept", { kept: true }),
          )
        ).status,
      ).toBe(200);
      const schema = await schemaDamage(runtime, {
        className: "BdpScope",
        name: "scope",
      });
      await schema.damage();

      // Each request retries the open, so each is answered 503 on its own.
      for (const attempt of ["first", "second"]) {
        const reply = await anonymous(kept);
        expect(reply.headers.get("retry-after")).toBe("5");
        expectReplyHeaders(reply, attempt);
        await expectProblem(reply, {
          status: 503,
          code: "temporarily-unavailable",
        });
      }
      const preflight = await anonymous(SERVICE_URL, { method: "OPTIONS" });
      expect(preflight.status).toBe(204);

      await schema.repair();
      const recovered = await anonymous(kept, JSON_ACCEPT);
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
        const response = await nodeFetch(
          runtime.fetch,
          settings.token,
        )(SERVICE_URL);
        expect(response.status).toBe(500);
        expectReplyHeaders(response);
        expect(await response.json()).toStrictEqual({
          type: "about:blank",
          title: "Internal Server Error",
          status: 500,
        });
      },
    );
  });
});
