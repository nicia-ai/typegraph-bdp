import { expect } from "vitest";
import { z } from "zod";

import { resourceSchema } from "../../src/contracts.ts";
import { replySchema } from "../../src/contracts/calls.ts";
import {
  changeEventSchema,
  importReportSchema,
} from "../../src/contracts/transfer.ts";
import { compareCodePoints } from "../../src/domain/compare.ts";
import { requireDefined } from "../../src/result.ts";
import type { ConformanceScope } from "./conformance-harnesses.ts";
import {
  bodyOf,
  callPath,
  expectProblem,
  JSON_TYPE,
  JSONL_TYPE,
  jsonOf,
  linesOf,
  nextOf,
} from "./http-fixture.ts";

// The shared HTTP cases, each keyed by its evidence ID. A case runs on every
// implementation whose profile meets the requirements its registry entry
// names, and reaches the scope only as a client does.

export type Case = (scope: ConformanceScope) => Promise<void>;

const MARKDOWN_TYPE = "text/markdown; charset=utf-8";
const rows = z.array(resourceSchema);
const asJson = { headers: { accept: JSON_TYPE } };
const asMarkdown = { headers: { accept: "text/markdown" } };
const descriptorSchema = z.looseObject({
  version: z.string(),
  links: z.looseObject({
    serviceMeta: z.string(),
    changes: z.string().optional(),
  }),
});

const getJson = (scope: ConformanceScope, path: string): Promise<Response> =>
  scope.send(path, asJson);

const postJson = (
  scope: ConformanceScope,
  path: string,
  body: unknown,
  accept = JSON_TYPE,
): Promise<Response> =>
  scope.send(path, {
    method: "POST",
    headers: { "content-type": JSON_TYPE, accept },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

// A Call with a JSON reply, settled however it settles.
async function call(
  scope: ConformanceScope,
  operation: string,
  request: Readonly<Record<string, unknown>>,
) {
  return bodyOf(await postJson(scope, operation, request), replySchema);
}

const core = (
  scope: ConformanceScope,
  member: string,
  args: Readonly<Record<string, unknown>>,
) => call(scope, callPath(member), { arguments: args });

const stdlib = (
  scope: ConformanceScope,
  member: string,
  args: Readonly<Record<string, unknown>>,
) => call(scope, `sys/packages/stdlib/${member}/-/call`, { arguments: args });

function successOf(reply: z.output<typeof replySchema>): unknown {
  expect(reply.outcome.kind).toBe("success");
  return reply.outcome.kind === "success" ? reply.outcome.value : undefined;
}

async function createNote(
  scope: ConformanceScope,
  id: string,
  body: Readonly<Record<string, unknown>> = { title: id },
) {
  return resourceSchema.parse(
    successOf(
      await core(scope, "create", {
        type: "note",
        body,
        requestedId: { kind: "exact", value: id },
      }),
    ),
  );
}

async function show(scope: ConformanceScope, id: string) {
  return bodyOf(await getJson(scope, id), resourceSchema);
}

const operationIds = (scope: ConformanceScope): ReadonlyArray<string> =>
  scope.profile.operations
    .map((name) => `sys/packages/${name}`)
    .toSorted(compareCodePoints);

const rootDescriptor: Case = async (scope) => {
  const reply = await getJson(scope, "");
  const descriptor = await bodyOf(reply, descriptorSchema);
  expect(descriptor.version).toBe("0.2.3");
  expect(descriptor.links.serviceMeta).toBe(`${scope.base}sys/capabilities`);
  expect(descriptor.links.changes).toBe(
    "changes" in scope.profile.capabilities.basis ?
      `${scope.base}-/changes`
    : undefined,
  );
};

const defaultMarkdown: Case = async (scope) => {
  for (const path of ["", "sys/capabilities", "-/types", scope.sample.id]) {
    const reply = await scope.send(path);
    expect({ path, type: reply.headers.get("content-type") }).toStrictEqual({
      path,
      type: MARKDOWN_TYPE,
    });
  }
  const offersList = "list" in scope.profile.capabilities.basis;
  for (const path of ["", ...(offersList ? ["-/list"] : [])]) {
    const reply = await scope.send(path, { headers: { accept: "*/*" } });
    expect({ path, type: reply.headers.get("content-type") }).toStrictEqual({
      path,
      type: "application/json",
    });
  }
};

const rootOverview: Case = async (scope) => {
  const overview = await scope.send("", asMarkdown);
  expect(overview.headers.get("content-type")).toBe(MARKDOWN_TYPE);
  const text = await overview.text();
  expect(text).toContain(`(${scope.base}sys/capabilities)`);
  expect(text).toContain(`(${scope.base}-/types)`);
  expect(text).toContain(`(${scope.base}-/operations)`);
};

const capabilitiesDocument: Case = async (scope) => {
  const capabilities = await show(scope, "sys/capabilities");
  expect(capabilities.type).toBe("Capabilities");
  expect(capabilities.body).toStrictEqual(scope.profile.capabilities);
  const scopeTraits = scope.profile.capabilities.scope;
  if (scopeTraits["revisionModel"] === "versioned")
    expect(scopeTraits["idModel"]).toBe("permanent");
  const markdown = await (
    await scope.send("sys/capabilities", asMarkdown)
  ).text();
  expect(markdown).toMatch(/^# Capabilities\n/mu);
};

const operationsIndex: Case = async (scope) => {
  const listed = await bodyOf(await getJson(scope, "-/operations"), rows);
  // RC7 orders neither index.
  expect(
    listed.map(({ id }) => id.id).toSorted(compareCodePoints),
  ).toStrictEqual(operationIds(scope));
  expect(new Set(listed.map(({ type }) => type))).toStrictEqual(
    new Set(["Operation"]),
  );
  const jsonl = await linesOf(
    await scope.send("-/operations", { headers: { accept: JSONL_TYPE } }),
    resourceSchema,
  );
  expect(jsonl).toStrictEqual(listed);
};

const typesIndex: Case = async (scope) => {
  const listed = await bodyOf(await getJson(scope, "-/types"), rows);
  const ids = listed.map(({ id }) => id.id);
  expect(ids).toContain("sys/packages/model/Bead");
  expect(new Set(ids).size).toBe(ids.length);
  for (const member of listed) {
    expect(member.type).toBe("BeadType");
    expect(await show(scope, member.id.id)).toStrictEqual(member);
  }
};

const showMedia: Case = async (scope) => {
  const markdown = await scope.send(scope.sample.id, asMarkdown);
  expect({
    type: markdown.headers.get("content-type"),
    link: markdown.headers.get("link"),
    vary: markdown.headers.get("vary"),
  }).toStrictEqual({
    type: MARKDOWN_TYPE,
    link: `<${scope.base}>; rel="service"`,
    vary: "Accept",
  });
  expect(await markdown.text()).toMatch(/^---\n/u);
  const json = await show(scope, scope.sample.id);
  expect({ id: json.id.id, type: json.type }).toStrictEqual({
    id: scope.sample.id,
    type: scope.sample.type,
  });
  await expectProblem(
    await scope.send(scope.sample.id, { headers: { accept: "text/csv" } }),
    { status: 406, code: "not-acceptable" },
  );
};

const problemShape: Case = async (scope) => {
  const missing = await scope.send("absent/resource");
  expect(missing.headers.get("content-type")).toBe("application/problem+json");
  expect(await missing.clone().json()).toStrictEqual({
    type: "tag:bdp.dev,2026:problem/resource-not-found",
    code: "resource-not-found",
    title: "resource not found",
    status: 404,
    retry: "never",
  });
  await expectProblem(missing, { status: 404, code: "resource-not-found" });
};

const validators: Case = async (scope) => {
  const first = await getJson(scope, scope.sample.id);
  const etag = first.headers.get("etag") ?? "";
  expect(etag).toMatch(/^"[\w-]+"$/u);
  const again = await scope.send(scope.sample.id, {
    headers: { accept: JSON_TYPE, "if-none-match": etag },
  });
  expect({ status: again.status, body: await again.text() }).toStrictEqual({
    status: 304,
    body: "",
  });
};

const actionFence: Case = async (scope) => {
  for (const path of [
    `${scope.sample.id}/-/nope`,
    "-/nope",
    `${scope.sample.id}/-`,
  ])
    await expectProblem(
      await scope.send(path),
      { status: 404, code: "resource-not-found" },
      path,
    );
  await expectProblem(await scope.send("a%2Fb"), {
    status: 400,
    code: "invalid-parameter",
  });
};

const queryRefusals: Case = async (scope) => {
  for (const query of ["?unknown=1", "?select=%5B&select=%5B"])
    await expectProblem(
      await scope.send(`${scope.sample.id}${query}`),
      { status: 400, code: "invalid-parameter" },
      query,
    );
};

const methodAllow: Case = async (scope) => {
  const refused = await scope.send(scope.sample.id, { method: "POST" });
  expect(refused.headers.get("allow")).toBe("OPTIONS, GET, HEAD");
  await expectProblem(refused, {
    status: 405,
    code: "capability-not-supported",
  });
};

const serviceMetadata: Case = async (scope) => {
  await expectProblem(
    await scope.send(scope.sample.id, { headers: { "BDP-Meta-Trace": "1" } }),
    { status: 400, code: "invalid-parameter" },
  );
};

const preflightAnswer: Case = async (scope) => {
  const preflight = await scope.send(scope.sample.id, {
    method: "OPTIONS",
    headers: {
      origin: "https://client.example.test",
      "access-control-request-method": "POST",
    },
  });
  expect({
    status: preflight.status,
    origin: preflight.headers.get("access-control-allow-origin"),
    methods: preflight.headers.get("access-control-allow-methods"),
  }).toStrictEqual({ status: 204, origin: "*", methods: "GET, HEAD, POST" });
};

const unversionedPin: Case = async (scope) => {
  await expectProblem(await scope.send(`${scope.sample.id}?revision=r1`), {
    status: 400,
    code: "invalid-parameter",
  });
  await expectProblem(await scope.send(`${scope.sample.id}/-/revisions`), {
    status: 501,
    code: "capability-not-supported",
  });
};

const listWindow: Case = async (scope) => {
  const whole = await bodyOf(await getJson(scope, "-/list"), rows);
  const ids = whole.map(({ id }) => id.id);
  expect(ids).toContain(scope.sample.id);
  expect(ids).toStrictEqual(ids.toSorted(compareCodePoints));
  expect(new Set(ids).size).toBe(ids.length);
  const walked: string[] = [];
  for (;;) {
    const after = walked.at(-1);
    const window = await bodyOf(
      await getJson(
        scope,
        `-/list?limit=2${after === undefined ? "" : `&after=${encodeURIComponent(after)}`}`,
      ),
      rows,
    );
    expect(window.length).toBeLessThanOrEqual(2);
    if (window.length === 0) break;
    walked.push(...window.map(({ id }) => id.id));
  }
  expect(walked).toStrictEqual(ids);
};

const callReply: Case = async (scope) => {
  const reply = await postJson(scope, callPath("create"), {
    arguments: {
      type: "note",
      body: { n: 1 },
      requestedId: { kind: "exact", value: "called/one" },
    },
  });
  expect(reply.status).toBe(200);
  expect(reply.headers.get("cache-control")).toMatch(/no-store/u);
  const settled = await bodyOf(reply, replySchema);
  expect(settled.transaction).toEqual(expect.any(String));
  expect(resourceSchema.parse(successOf(settled)).id.id).toBe("called/one");
  expect((await show(scope, "called/one")).body).toStrictEqual({ n: 1 });
};

const callFaultStatus: Case = async (scope) => {
  const reply = await postJson(scope, callPath("create"), {
    arguments: {
      type: "note",
      body: {},
      requestedId: { kind: "exact", value: scope.sample.id },
    },
  });
  expect(reply.status).toBe(409);
  expect(await bodyOf(reply, replySchema)).toMatchObject({
    outcome: {
      kind: "fault",
      problem: { code: "identity-taken", status: 409 },
    },
  });
};

const callReplay: Case = async (scope) => {
  const request = {
    arguments: {
      type: "note",
      body: { once: true },
      requestedId: { kind: "exact", value: "replayed" },
    },
    idempotencyKey: "conformance-key",
  };
  const first = await call(scope, callPath("create"), request);
  expect(await call(scope, callPath("create"), request)).toStrictEqual(first);
  await expectProblem(
    await postJson(scope, callPath("create"), {
      ...request,
      arguments: { ...request.arguments, body: { once: false } },
    }),
    { status: 400, code: "invalid-parameter" },
  );
};

const callInput: Case = async (scope) => {
  for (const [body, code] of [
    ["{", "malformed-request"],
    ['{"arguments":{},"arguments":{}}', "malformed-request"],
    ['{"arguments":{},"extra":1}', "malformed-request"],
    ['{"arguments":{},"metadata":{"outputMode":"x"}}', "invalid-parameter"],
  ] as const)
    await expectProblem(
      await postJson(scope, callPath("create"), body),
      { status: 400, code },
      body,
    );
  await expectProblem(
    await postJson(scope, `${callPath("create")}?dryRun=true`, {
      arguments: {},
    }),
    { status: 400, code: "invalid-parameter" },
  );
  await expectProblem(
    await postJson(scope, "sys/packages/core/none/-/call", { arguments: {} }),
    { status: 404, code: "resource-not-found" },
  );
  await expectProblem(
    await scope.send(callPath("create"), {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "{}",
    }),
    { status: 415, code: "unsupported-media-type" },
  );
};

const callFormats: Case = async (scope) => {
  const listing = (accept: string) =>
    postJson(
      scope,
      callPath("list"),
      {
        arguments: {
          where: [{ kind: "is-type", type: { type: scope.sample.type } }],
        },
      },
      accept,
    );
  const markdown = await listing("text/markdown");
  expect(markdown.headers.get("content-type")).toBe(MARKDOWN_TYPE);
  expect(await markdown.text()).toContain(
    `](${new URL(scope.sample.id, scope.base).href})`,
  );
  const lines = (await (await listing(JSONL_TYPE)).text()).split("\n");
  expect(lines.length).toBeGreaterThanOrEqual(3);
  const settlement = z.looseObject({ outcome: z.looseObject({}) });
  expect(jsonOf(lines[0] ?? "", settlement)).toBeDefined();
  expect(jsonOf(lines.at(-1) ?? "", settlement).outcome).toMatchObject({
    kind: "success",
  });
  const sse = await (await listing("text/event-stream")).text();
  expect(sse).toMatch(/^event: start\ndata: .+\n\n/u);
  expect(sse).toMatch(/\nevent: reply\ndata: .+\n\n$/u);
  await expectProblem(await listing("text/csv"), {
    status: 406,
    code: "not-acceptable",
  });
};

const updateGuard: Case = async (scope) => {
  const before = await show(scope, scope.sample.id);
  const stale = await postJson(scope, callPath("update"), {
    arguments: {
      target: { id: scope.sample.id },
      body: { kind: "merge", value: { title: "Never" } },
      ifRevision: "not-a-revision",
    },
  });
  expect(stale.status).toBe(412);
  expect(await bodyOf(stale, replySchema)).toMatchObject({
    outcome: { kind: "fault", problem: { code: "revision-mismatch" } },
  });
  const edited = resourceSchema.parse(
    successOf(
      await core(scope, "update", {
        target: { id: scope.sample.id },
        body: { kind: "merge", value: { title: "Edited" } },
        ...(before.id.rev === undefined ? {} : { ifRevision: before.id.rev }),
      }),
    ),
  );
  expect(edited.body).toMatchObject({ title: "Edited", tags: ["a", "b"] });
};

const revisionHistory: Case = async (scope) => {
  for (const title of ["Second", "Third"])
    successOf(
      await core(scope, "update", {
        target: { id: scope.sample.id },
        body: { kind: "merge", value: { title } },
      }),
    );
  const titles: unknown[] = [];
  let next: string | undefined = `${scope.sample.id}/-/revisions?limit=1`;
  const revisions: string[] = [];
  while (next !== undefined) {
    const page = await getJson(scope, next);
    expect(page.headers.get("cache-control")).toMatch(/\bno-store\b/u);
    next = nextOf(page);
    for (const revision of await bodyOf(page, rows)) {
      titles.push(
        z.looseObject({ title: z.string() }).parse(revision.body).title,
      );
      revisions.push(requireDefined(revision.id.rev, "An unrevised history"));
    }
  }
  expect(titles).toStrictEqual(["Sample", "Second", "Third"]);
  const pinned = await show(
    scope,
    `${scope.sample.id}?revision=${encodeURIComponent(requireDefined(revisions[0], "first"))}`,
  );
  expect(pinned.body).toMatchObject({ title: "Sample" });
};

const tombstone: Case = async (scope) => {
  await createNote(scope, "doomed");
  const preview = await core(scope, "delete", {
    target: { id: "doomed" },
    dryRun: true,
  });
  successOf(preview);
  expect((await show(scope, "doomed")).body).toStrictEqual({
    title: "doomed",
  });
  successOf(await core(scope, "delete", { target: { id: "doomed" } }));
  await expectProblem(await scope.send("doomed"), {
    status: 410,
    code: "resource-erased",
  });
  const history = await bodyOf(
    await getJson(scope, "doomed/-/revisions"),
    rows,
  );
  expect(history.at(-1)).toMatchObject({ retired: true, body: null });
  const listed = await bodyOf(await getJson(scope, "-/list"), rows);
  expect(listed.map(({ id }) => id.id)).not.toContain("doomed");
};

const changesTransaction: Case = async (scope) => {
  const head = (await linesOf(await scope.send("-/changes"), changeEventSchema))
    .length;
  await createNote(scope, "logged");
  const events = await linesOf(
    await scope.send(`-/changes?after=${String(head)}`),
    changeEventSchema,
  );
  expect(events.map(({ kind }) => kind)).toStrictEqual([
    "call-enter",
    "created",
    "call-leave",
  ]);
  const [enter, created, leave] = events;
  // One Call: its frames share a call ID, and its one write ends its
  // transaction.
  expect(enter?.callId).toEqual(expect.any(String));
  expect(leave?.callId).toBe(enter?.callId);
  expect(created).toMatchObject({
    callId: enter?.callId,
    lastInTransaction: true,
    subject: { id: "logged" },
  });
  expect(leave).toMatchObject({ outcome: { kind: "success" } });
  expect(events.map(({ ordinal }) => ordinal)).toStrictEqual([
    head + 1,
    head + 2,
    head + 3,
  ]);
};

const changesSse: Case = async (scope) => {
  await createNote(scope, "streamed");
  const all = await linesOf(await scope.send("-/changes"), changeEventSchema);
  const stream = await scope.send("-/changes?limit=2", {
    headers: { accept: "text/event-stream", "last-event-id": "1" },
  });
  expect(stream.headers.get("content-type")).toBe("text/event-stream");
  const text = await stream.text();
  expect(text).toMatch(
    /^: keepalive\n\nid: 2\ndata: .+\n\nid: 3\ndata: .+\n\n$/u,
  );
  const delivered = [...text.matchAll(/^data: (.+)$/gmu)].map(([, data]) =>
    jsonOf(data ?? "", changeEventSchema),
  );
  expect(delivered).toStrictEqual(all.slice(1, 3));
};

const exportRound: Case = async (scope) => {
  const whole = await linesOf(
    await scope.send("-/export?history=true"),
    z.looseObject({ kind: z.string().optional() }),
  );
  expect(whole[0]).toMatchObject({
    kind: "export-begin",
    scope: scope.base,
    history: true,
  });
  expect(whole.at(-1)).toStrictEqual({
    kind: "export-end",
    count: whole.length - 2,
  });
  const segmented: unknown[] = [];
  let next: string | undefined = "-/export?history=true&limit=1";
  while (next !== undefined) {
    const segment = await scope.send(next);
    next = nextOf(segment);
    segmented.push(...(await linesOf(segment, z.unknown())));
  }
  expect(segmented.slice(1)).toStrictEqual(whole.slice(1));
};

const importReport: Case = async (scope) => {
  const exported = await (await scope.send("-/export")).text();
  const imported = (query: string) =>
    scope
      .send(`-/import?${query}`, {
        method: "POST",
        headers: { "content-type": JSONL_TYPE, accept: JSON_TYPE },
        body: exported,
      })
      .then((reply) => bodyOf(reply, importReportSchema));
  const records = exported.split("\n").length - 3;
  // An identical record is no conflict: it replays unchanged.
  expect(await imported("conflict=fail")).toMatchObject({
    imported: records,
    skipped: 0,
    conflicts: [],
    created: 0,
    updated: 0,
    unchanged: records,
  });
  const changed = exported.replace('"title":"Sample"', '"title":"Changed"');
  const preview = await scope
    .send("-/import?conflict=replace&dryRun=true", {
      method: "POST",
      headers: { "content-type": JSONL_TYPE, accept: JSON_TYPE },
      body: changed,
    })
    .then((reply) => bodyOf(reply, importReportSchema));
  expect(preview).toMatchObject({ updated: 1, created: 0 });
  expect((await show(scope, scope.sample.id)).body).toMatchObject({
    title: "Sample",
  });
  await expectProblem(
    await scope.send("-/import", {
      method: "POST",
      headers: { "content-type": JSONL_TYPE },
      body: '{"kind":"export-end","count":0}\n',
    }),
    { status: 400, code: "malformed-request" },
  );
};

const stdlibQuery: Case = async (scope) => {
  await createNote(scope, "queried/one", { title: "Kept", rank: 2 });
  await createNote(scope, "queried/two", { title: "Dropped", rank: 1 });
  const value = z.array(resourceSchema).parse(
    successOf(
      await stdlib(scope, "query", {
        where: {
          kind: "all",
          of: [
            {
              kind: "cond",
              condition: { kind: "is-type", type: { type: "note" } },
            },
            {
              kind: "cond",
              condition: {
                kind: "compare",
                field: ["body", "rank"],
                op: "ge",
                value: 2,
              },
            },
          ],
        },
      }),
    ),
  );
  expect(value.map(({ id }) => id.id)).toStrictEqual(["queried/one"]);
  expect(
    successOf(
      await stdlib(scope, "count", {
        where: {
          kind: "cond",
          condition: { kind: "is-type", type: { type: "note" } },
        },
      }),
    ),
  ).toBeGreaterThanOrEqual(3);
  // Refused before dispatch, with the reason stdlib names.
  await expectProblem(
    await postJson(scope, "sys/packages/stdlib/query/-/call", {
      arguments: { where: { kind: "cond", condition: { kind: "sideways" } } },
    }),
    {
      status: 400,
      code: "invalid-parameter",
      stdlibReason: "malformed-query",
    },
  );
};

export const cases: Readonly<Record<string, Case>> = {
  "suite.root-descriptor": rootDescriptor,
  "suite.default-markdown": defaultMarkdown,
  "suite.root-overview": rootOverview,
  "suite.capabilities": capabilitiesDocument,
  "suite.operations-index": operationsIndex,
  "suite.types-index": typesIndex,
  "suite.show-media": showMedia,
  "suite.problem-shape": problemShape,
  "suite.validators": validators,
  "suite.action-fence": actionFence,
  "suite.query-refusals": queryRefusals,
  "suite.method-allow": methodAllow,
  "suite.service-metadata": serviceMetadata,
  "suite.preflight": preflightAnswer,
  "suite.unversioned-pin": unversionedPin,
  "suite.list-window": listWindow,
  "suite.call-reply": callReply,
  "suite.call-fault-status": callFaultStatus,
  "suite.call-replay": callReplay,
  "suite.call-input": callInput,
  "suite.call-formats": callFormats,
  "suite.update-guard": updateGuard,
  "suite.revisions": revisionHistory,
  "suite.tombstone": tombstone,
  "suite.changes-transaction": changesTransaction,
  "suite.changes-sse": changesSse,
  "suite.export": exportRound,
  "suite.import": importReport,
  "suite.query": stdlibQuery,
};
