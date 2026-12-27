import { describe, expect, it } from "vitest";

import { createSqliteStore } from "../../src/adapters/typegraph/sqlite.ts";
import { replySchema } from "../../src/contracts/calls.ts";
import { InterruptedCallError } from "../../src/engine/run-call.ts";
import { AppError, UpstreamError } from "../../src/errors.ts";
import {
  bodyOf,
  callPath,
  expectProblem,
  JSON_TYPE,
  jsonRequest,
  PAGE_TYPE,
  serve,
} from "./http-fixture.ts";
import { withStore } from "./storage-engines.ts";

// A store that fails after a Call was dispatched. The caller is told the Call
// ran and what became of it is unknown, which a bare Problem would deny.

const creating = jsonRequest({
  arguments: {
    type: "note",
    body: {},
    requestedId: { kind: "exact", value: "n" },
  },
});

describe("a Call whose store fails after dispatch", () => {
  it.each(["", "?bdp-page-size=1"])(
    "answers with a fault Reply and reports the cause (%s)",
    async (query) => {
      const lost = new UpstreamError("PostgreSQL", "connection reset");
      const reported: unknown[] = [];
      await withStore(createSqliteStore(), async (store) => {
        const failing = {
          ...store,
          call: {
            ...store.call,
            call: () => {
              const problem = {
                type: "tag:bdp.dev,2026:problem/upstream-failure",
                title: "upstream failure",
                status: 502,
                code: "upstream-failure",
                retry: "never",
              } as const;
              return Promise.reject(
                new InterruptedCallError(
                  {
                    callId: "c",
                    cause: "c",
                    outcome: { kind: "fault", problem },
                  },
                  lost,
                ),
              );
            },
          },
        };
        const { send } = serve({
          store: failing,
          reportFault: ({ error }) => reported.push(error),
        });
        const member = query === "" ? "create" : "list";
        const reply = await send(
          `${callPath(member)}${query}`,
          query === "" ? creating : (
            {
              method: "POST",
              headers: { "content-type": JSON_TYPE, accept: PAGE_TYPE },
              body: JSON.stringify({ arguments: {} }),
            }
          ),
        );
        expect(reply.status).toBe(502);
        expect(await bodyOf(reply, replySchema)).toMatchObject({
          outcome: { kind: "fault", problem: { code: "upstream-failure" } },
        });
        expect(reported).toMatchObject([{ cause: lost }]);
      });
    },
  );

  // Fails every commit until told not to, then checks nothing was kept.
  const failingWith = async (
    cause: AppError,
    check: (reply: Response) => Promise<void>,
  ): Promise<void> => {
    let failing = true;
    const opening = createSqliteStore({
      beforeCommit: () => {
        if (failing) throw cause;
      },
    });
    await withStore(opening, async (store) => {
      const { send } = serve({ store });
      await check(await send(callPath("create"), creating));
      failing = false;
      await expectProblem(await send("n"), {
        status: 404,
        code: "resource-not-found",
      });
    });
  };

  it("settles an upstream failure as a Reply and keeps nothing", async () => {
    await failingWith(
      new UpstreamError("PostgreSQL", "gone"),
      async (reply) => {
        expect(reply.status).toBe(502);
        expect(await bodyOf(reply, replySchema)).toMatchObject({
          outcome: { kind: "fault", problem: { code: "upstream-failure" } },
        });
      },
    );
  });

  it("answers its own defect with a bare 500 and keeps nothing", async () => {
    await failingWith(new AppError("internal", "a defect"), (reply) => {
      expect(reply.status).toBe(500);
      return Promise.resolve();
    });
  });
});
