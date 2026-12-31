import { expect } from "vitest";
import { z } from "zod";

import { PROTOCOL_VERSION, resourceSchema } from "../../src/contracts.ts";
import { replySchema } from "../../src/contracts/calls.ts";
import {
  changeEventSchema,
  importReportSchema,
} from "../../src/contracts/transfer.ts";
import { compareCodePoints } from "../../src/domain/compare.ts";
import { requireDefined } from "../../src/result.ts";
import { callCases } from "./conformance-call-cases.ts";
import {
  call,
  type Case,
  core,
  createNote,
  getJson,
  getPage,
  isNote,
  postJson,
  show,
  stdlib,
  successOf,
} from "./conformance-client.ts";
import type { ConformanceScope } from "./conformance-harnesses.ts";
import { requestCases } from "./conformance-request-cases.ts";
import {
  bodyOf,
  callPath,
  expectProblem,
  frontMatterOf,
  JSON_TYPE,
  JSONL_TYPE,
  jsonOf,
  linesOf,
  nextOf,
  PAGE_TYPE,
} from "./http-fixture.ts";

// The shared HTTP cases, each keyed by its evidence ID. A case runs on every
// implementation whose profile meets the requirements its registry entry
// names, and reaches the scope only as a client does.

const MARKDOWN_TYPE = "text/markdown; charset=utf-8";
const rows = z.array(resourceSchema);
const asMarkdown = { headers: { accept: "text/markdown" } };

const operationIds = (scope: ConformanceScope): ReadonlyArray<string> =>
  [...scope.profile.operations, ...(scope.profile.ownOperations ?? [])]
    .map((name) => `sys/packages/${name}`)
    .toSorted(compareCodePoints);

const rootDescriptor: Case = async (scope) => {
  const descriptor = await bodyOf(
    await getJson(scope, ""),
    z.looseObject({ version: z.string() }),
  );
  expect(descriptor.version).toBe(PROTOCOL_VERSION);
  expect(descriptor).not.toHaveProperty("links");
};

const defaultMarkdown: Case = async (scope) => {
  const paths = ["", "-/capabilities", "-/types", "-/operations"];
  const expected = (path: string) => ({ path, type: MARKDOWN_TYPE });
  const offersList = "list" in scope.profile.capabilities.intrinsics;
  const discovery = [...paths, ...(offersList ? ["-/list"] : [])];
  for (const path of [...discovery, scope.sample.id]) {
    const reply = await scope.send(path);
    expect({ path, type: reply.headers.get("content-type") }).toStrictEqual(
      expected(path),
    );
  }
  for (const path of [...discovery, scope.sample.id]) {
    const reply = await scope.send(path, { headers: { accept: "*/*" } });
    expect({ path, type: reply.headers.get("content-type") }).toStrictEqual(
      expected(path),
    );
  }
};

const rootOverview: Case = async (scope) => {
  const overview = await scope.send("", asMarkdown);
  expect(overview.headers.get("content-type")).toBe(MARKDOWN_TYPE);
  const text = await overview.text();
  const { about, ...inline } = await bodyOf(
    await getJson(scope, ""),
    z.looseObject({ about: z.string().optional() }),
  );
  expect(frontMatterOf(text)).toStrictEqual(
    about === undefined ? inline : (
      { ...inline, $bdp: { bodyProperty: "about" } }
    ),
  );
  expect(text.slice(text.indexOf("\n---\n") + 5)).toBe(about ?? "");
};

const listLimits = z.object({ maxResultSize: z.int().positive().optional() });

const capabilitiesDocument: Case = async (scope) => {
  const reply = await getJson(scope, "-/capabilities");
  expect(reply.headers.get("link")).toBe(`<${scope.base}>; rel="service"`);
  expect(await reply.json()).toStrictEqual(scope.profile.capabilities);
  await expectProblem(await scope.send("sys/capabilities"), {
    status: 404,
    code: "resource-not-found",
  });
  const scopeTraits = scope.profile.capabilities.scope;
  if (scopeTraits["revisionModel"] === "versioned")
    expect(scopeTraits["idModel"]).toBe("permanent");
  const markdown = await (
    await scope.send("-/capabilities", asMarkdown)
  ).text();
  expect(markdown).toMatch(/^# Capabilities\n/mu);
  expect(frontMatterOf(markdown)).toStrictEqual(scope.profile.capabilities);
  const { list } = scope.profile.capabilities.intrinsics;
  const { maxResultSize } = listLimits.parse(list);
  expect(markdown).toMatch(
    maxResultSize === undefined ? /^- List$/mu : (
      new RegExp(
        `^- List \\(up to ${maxResultSize} matches per result\\)$`,
        "mu",
      )
    ),
  );
};

const operationsIndex: Case = async (scope) => {
  const listed = await bodyOf(await getJson(scope, "-/operations"), rows);
  // The contract orders neither index.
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
    vary: "Accept, BDP-Version, BDP-Request-Metadata",
  });
  expect(await markdown.text()).toMatch(/^---\n/u);
  const json = await show(scope, scope.sample.id);
  expect({ id: json.id.id, type: json.type }).toStrictEqual({
    id: scope.sample.id,
    type: scope.sample.type,
  });
  for (const [accept, type] of [
    ["text/markdown, application/json;q=0.5", MARKDOWN_TYPE],
    ["*/*, text/markdown;q=0", JSON_TYPE],
    // What a browser sends when a link is followed.
    ["text/html,application/xhtml+xml,*/*;q=0.8", MARKDOWN_TYPE],
  ] as const) {
    const reply = await scope.send(scope.sample.id, { headers: { accept } });
    expect({ accept, type: reply.headers.get("content-type") }).toStrictEqual({
      accept,
      type,
    });
  }
  for (const accept of ["text/csv", "text/html"])
    await expectProblem(
      await scope.send(scope.sample.id, { headers: { accept } }),
      { status: 406, code: "not-acceptable" },
      accept,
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
    retry: "after-state-change",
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
  // Nothing decoded becomes a fence.
  await expectProblem(await scope.send("%2D/list"), {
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
    code: "method-not-allowed",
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

// Every window of a scope read past the last ID of the one before it.
const idWindows: Case = async (scope) => {
  const windowAt = async (query: string) =>
    (
      await bodyOf(
        await getJson(
          scope,
          `-/list?includeSystem=true&orderById=true${query}`,
        ),
        rows,
      )
    ).map(({ id }) => id.id);
  const after = (id: string) => `&afterId=${encodeURIComponent(id)}`;
  const whole = await windowAt("");
  const size = Math.ceil(whole.length / 5);
  const windows: string[] = [];
  for (let boundary = ""; ;) {
    const found = await windowAt(`${boundary}&limit=${size}`);
    windows.push(...found);
    if (found.length < size) break;
    boundary = after(requireDefined(found.at(-1), "A full window has a last"));
  }
  expect(windows).toStrictEqual(whole);
  // A boundary need name nothing, and stands between the IDs around it.
  const middle = requireDefined(whole[size], "The scope has a middle");
  expect(await windowAt(after(`${middle}~`))).toStrictEqual(
    whole.filter((id) => compareCodePoints(id, `${middle}~`) > 0),
  );
  const { type } = scope.sample;
  const ofType = await windowAt(`&type=${encodeURIComponent(type)}`);
  expect(
    await windowAt(
      `&type=${encodeURIComponent(type)}${after(requireDefined(ofType[0], type))}&limit=1`,
    ),
  ).toStrictEqual(ofType.slice(1, 2));
  const paged = rows.parse(
    await walk(
      scope,
      await getPage(
        scope,
        `-/list?includeSystem=true&orderById=true${after(middle)}&bdp-page-size=2&limit=5`,
      ),
      2,
    ),
  );
  expect(paged.map(({ id }) => id.id)).toStrictEqual(
    whole.slice(size + 1, size + 6),
  );
  for (const query of [
    "orderById=false",
    "orderById=",
    "orderById=true&orderById=true",
    "afterId=a",
    "orderById=true&afterId=a&afterId=b",
    "orderById=true&afterId=",
    "orderById=true&afterId=a%2F..",
    "orderById=true&afterId=a%2F%2Fb",
    "orderById=true&afterId=a@r7",
    "orderById=true&sort=id",
  ])
    await expectProblem(
      await getJson(scope, `-/list?${query}`),
      { status: 400, code: "invalid-parameter" },
      query,
    );
};

const listWindow: Case = async (scope) => {
  const everything = await bodyOf(
    await getJson(scope, "-/list?includeSystem=true"),
    rows,
  );
  const ids = everything.map(({ id }) => id.id);
  expect(ids).toContain(scope.sample.id);
  expect(ids).toContain("sys/packages/model/Bead");
  expect(ids).toStrictEqual(ids.toSorted(compareCodePoints));
  expect(new Set(ids).size).toBe(ids.length);
  const idsAt = async (query: string) =>
    (await bodyOf(await getJson(scope, `-/list${query}`), rows)).map(
      ({ id }) => id.id,
    );
  const own = ids.filter((id) => !id.startsWith("sys/"));
  expect(await idsAt("")).toStrictEqual(own);
  expect(await idsAt("?limit=0")).toStrictEqual(own);
  expect(await idsAt("?limit=3&includeSystem=true")).toStrictEqual(
    ids.slice(0, 3),
  );
  const { maxResultSize } = listLimits.parse(
    scope.profile.capabilities.intrinsics["list"],
  );
  if (maxResultSize === undefined)
    expect(await idsAt(`?limit=${"9".repeat(40)}`)).toStrictEqual(own);
  else expect(await idsAt(`?limit=${maxResultSize}`)).toStrictEqual(own);
  for (const query of [
    "?limit=-1",
    "?limit=x",
    "?after=a",
    "?includeSystem=1",
    ...(maxResultSize === undefined ?
      []
    : [`?limit=${maxResultSize + 1}`, `?limit=${maxResultSize + 1}&body.no=1`]),
  ])
    await expectProblem(
      await getJson(scope, `-/list${query}`),
      { status: 400, code: "invalid-parameter" },
      query,
    );
};

const callReply: Case = async (scope) => {
  const id = scope.idOf("called/one");
  const reply = await postJson(scope, callPath("create"), {
    arguments: {
      ...scope.note,
      body: { n: 1 },
      requestedId: { kind: "exact", value: id },
    },
  });
  expect(reply.status).toBe(200);
  expect(reply.headers.get("cache-control")).toMatch(/no-store/u);
  const settled = await bodyOf(reply, replySchema);
  expect(settled.transaction).toEqual(expect.any(String));
  expect(resourceSchema.parse(successOf(settled)).id.id).toBe(id);
  expect((await show(scope, id)).body).toStrictEqual({ n: 1 });
};

const callFaultStatus: Case = async (scope) => {
  const reply = await postJson(scope, callPath("create"), {
    arguments: {
      ...scope.note,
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
      ...scope.note,
      body: { once: true },
      requestedId: { kind: "exact", value: scope.idOf("replayed") },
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
          where: [isNote(scope)],
        },
      },
      accept,
    );
  const markdown = await listing("text/markdown");
  expect(markdown.headers.get("content-type")).toBe(MARKDOWN_TYPE);
  expect(await markdown.text()).toContain(
    `](${new URL(scope.sample.id, scope.base).href})`,
  );
  // A stream is its items alone, with no opening and no trailing Reply.
  const items = successOf(await bodyOf(await listing(JSON_TYPE), replySchema));
  expect(await linesOf(await listing(JSONL_TYPE), z.unknown())).toStrictEqual(
    items,
  );
  const sse = await (await listing("text/event-stream")).text();
  expect(sse).toMatch(/^(?:data: .+\n\n)+$/u);
  expect(
    [...sse.matchAll(/^data: (.+)$/gmu)].map(([, data]) =>
      jsonOf(data ?? "", z.unknown()),
    ),
  ).toStrictEqual(items);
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
    code: "resource-retired",
  });
  const history = await bodyOf(
    await getJson(scope, "doomed/-/revisions"),
    rows,
  );
  expect(history.at(-1)).toMatchObject({ retired: true, body: null });
  const { rev = "" } = requireDefined(history.at(-1), "A tombstone").id;
  const pinned = await scope.send(
    `doomed?revision=${encodeURIComponent(rev)}`,
    asMarkdown,
  );
  expect(pinned.status).toBe(200);
  expect(pinned.headers.get("content-type")).toMatch(/^text\/markdown/u);
  expect(await pinned.text()).toMatch(/"?retired"?: true/u);
  const listed = await bodyOf(await getJson(scope, "-/list"), rows);
  expect(listed.map(({ id }) => id.id)).not.toContain("doomed");
};

const changesTransaction: Case = async (scope) => {
  const before = await scope.send("-/changes");
  const epoch = before.headers.get("bdp-change-epoch") ?? "";
  const head = (await linesOf(before, changeEventSchema)).length;
  await createNote(scope, "logged");
  const events = await linesOf(
    await scope.send(`-/changes?epoch=${epoch}&after=${String(head)}`),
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
    subject: { id: scope.idOf("logged") },
  });
  expect(leave).toMatchObject({ outcome: { kind: "success" } });
  expect(events.map(({ ordinal }) => ordinal)).toStrictEqual([
    head + 1,
    head + 2,
    head + 3,
  ]);
  const edited = resourceSchema.parse(
    successOf(
      await core(scope, "update", {
        target: { id: scope.idOf("logged") },
        body: { kind: "merge", value: { title: "Edited" } },
      }),
    ),
  );
  const [, updated] = await linesOf(
    await scope.send(`-/changes?epoch=${epoch}&after=${String(head + 3)}`),
    changeEventSchema,
  );
  // An update carries the whole of what it left, never a patch.
  expect(updated).toMatchObject({
    kind: "updated",
    subject: edited.id,
    content: {
      kind: "full",
      representation: { type: edited.type, body: { title: "Edited" } },
    },
  });
};

const changesSse: Case = async (scope) => {
  await createNote(scope, "streamed");
  const whole = await scope.send("-/changes");
  const epoch = whole.headers.get("bdp-change-epoch") ?? "";
  const all = await linesOf(whole, changeEventSchema);
  const resumed = (lastEventId: string) =>
    scope.send("-/changes?limit=2", {
      headers: { accept: "text/event-stream", "last-event-id": lastEventId },
    });
  const stream = await resumed(`${epoch}:1`);
  expect(stream.headers.get("content-type")).toBe("text/event-stream");
  expect(stream.headers.get("bdp-change-epoch")).toBe(epoch);
  const text = await stream.text();
  expect(
    [...text.matchAll(/^id: (.+)$/gmu)].map(([, eventId]) => eventId),
  ).toStrictEqual([`${epoch}:2`, `${epoch}:3`]);
  const delivered = [...text.matchAll(/^data: (.+)$/gmu)].map(([, data]) =>
    jsonOf(data ?? "", changeEventSchema),
  );
  expect(delivered).toStrictEqual(all.slice(1, 3));
  for (const malformed of ["1", `${epoch}:`, `${epoch}:x`, ":1"])
    await expectProblem(
      await resumed(malformed),
      { status: 400, code: "invalid-parameter" },
      malformed,
    );
};

const changesEpoch: Case = async (scope) => {
  const whole = await scope.send("-/changes");
  const epoch = whole.headers.get("bdp-change-epoch") ?? "";
  const events = await linesOf(whole, changeEventSchema);
  expect(new Set(events.map((event) => event.epoch))).toStrictEqual(
    new Set([epoch]),
  );
  const head = events.length;
  const refused = async (query: string, status: number, code: string) =>
    expectProblem(
      await scope.send(`-/changes?${query}`),
      { status, code },
      query,
    );
  await refused("after=1", 400, "invalid-parameter");
  await refused("epoch=&after=1", 400, "invalid-parameter");
  await refused(
    `epoch=${epoch}&after=${String(head + 1)}`,
    400,
    "invalid-parameter",
  );
  // Another log's checkpoint is stale whatever its position.
  await refused(
    `epoch=another&after=${String(head + 1)}`,
    410,
    "cursor-expired",
  );
  expect(
    await linesOf(
      await scope.send(`-/changes?epoch=${epoch}&after=${String(head)}`),
      changeEventSchema,
    ),
  ).toStrictEqual([]);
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
    { status: 400, code: "invalid-parameter" },
  );
};

const importHistory: Case = async (scope) => {
  // A replayed history covers every revision again and writes none.
  const history = await (await scope.send("-/export?history=true")).text();
  const covered = history
    .trimEnd()
    .split("\n")
    .slice(1, -1)
    .map((line) => jsonOf(line, resourceSchema));
  const replayed = await scope
    .send("-/import", {
      method: "POST",
      headers: { "content-type": JSONL_TYPE, accept: JSON_TYPE },
      body: history,
    })
    .then((reply) => bodyOf(reply, importReportSchema));
  expect(replayed).toStrictEqual({
    imported: covered.length,
    skipped: 0,
    conflicts: [],
    identities: new Set(covered.map(({ id }) => id.id)).size,
    revisions: covered.length,
  });
};

const exportSnapshot: Case = async (scope) => {
  const { intrinsics } = scope.profile.capabilities;
  const file = await linesOf(await scope.send("-/export"), z.looseObject({}));
  expect(file[0]).toMatchObject({ kind: "export-begin" });
  expect(file[0]?.["history"]).not.toBe(true);
  // A file names a place in the change log only where there is one.
  expect("changeOrdinal" in (file[0] ?? {})).toBe("changes" in intrinsics);
  expect(file.at(-1)).toStrictEqual({
    kind: "export-end",
    count: file.length - 2,
  });
  const ids = file.slice(1, -1).map((line) => resourceSchema.parse(line).id.id);
  expect(ids).toContain(scope.sample.id);
  for (const [feature, query, expected] of [
    [
      "history",
      "history=true",
      { status: 501, code: "capability-not-supported" },
    ],
    ["continuation", "limit=1", { status: 400, code: "invalid-parameter" }],
  ] as const)
    if (intrinsics["export"]?.[feature] !== true)
      await expectProblem(
        await scope.send(`-/export?${query}`),
        expected,
        query,
      );
};

const unversionedGuard: Case = async (scope) => {
  await expectProblem(
    await postJson(scope, callPath("update"), {
      arguments: {
        target: { id: scope.sample.id },
        body: { kind: "merge", value: { title: "Never" } },
        ifRevision: "r1",
      },
    }),
    { status: 501, code: "capability-not-supported" },
  );
  expect((await show(scope, scope.sample.id)).body).toMatchObject({
    title: "Sample",
  });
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
              condition: isNote(scope),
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
  expect(value.map(({ id }) => id.id)).toStrictEqual([
    scope.idOf("queried/one"),
  ]);
  expect(
    successOf(
      await stdlib(scope, "count", {
        where: {
          kind: "cond",
          condition: isNote(scope),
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

const pageSchema = z.strictObject({
  items: z.array(z.unknown()),
  next: z.string().optional(),
});

// Every item of a paged read, following each `next` link as it is given.
async function walk(
  scope: ConformanceScope,
  first: Response,
  size: number,
): Promise<ReadonlyArray<unknown>> {
  const items: unknown[] = [];
  let reply = first;
  for (;;) {
    const page = await bodyOf(reply, pageSchema);
    expect(page.items.length).toBeLessThanOrEqual(size);
    items.push(...page.items);
    if (page.next === undefined) return items;
    expect(page.next.startsWith(`${scope.base}-/pages/`)).toBe(true);
    // Without a preference the next page keeps the format of this one.
    const retried = await bodyOf(await scope.send(page.next), pageSchema);
    reply = await scope.send(page.next);
    expect(reply.headers.get("content-type")).toBe(PAGE_TYPE);
    expect(await reply.clone().json()).toStrictEqual(retried);
  }
}

const formatControl: Case = async (scope) => {
  for (const path of ["", "-/capabilities", scope.sample.id]) {
    const chosen = await scope.send(`${path}?bdp-format=json`, asMarkdown);
    expect(chosen.headers.get("content-type")).toBe(JSON_TYPE);
    expect(await chosen.json()).toStrictEqual(
      await (await getJson(scope, path)).json(),
    );
  }
  for (const [query, status, code] of [
    ["?bdp-format=", 400, "invalid-parameter"],
    ["?bdp-format=json&bdp-format=json", 400, "invalid-parameter"],
    ["?format=json", 400, "invalid-parameter"],
    ["?bdp-format=JSON", 406, "not-acceptable"],
    ["?bdp-format=sse", 406, "not-acceptable"],
  ] as const)
    await expectProblem(
      await scope.send(`${scope.sample.id}${query}`),
      { status, code },
      query,
    );
};

const indexPages: Case = async (scope) => {
  for (const path of ["-/types", "-/operations"]) {
    const whole = await bodyOf(await getJson(scope, path), rows);
    expect(
      await walk(scope, await getPage(scope, `${path}?bdp-page-size=5`), 5),
    ).toStrictEqual(whole);
  }
  // A size alone asks for pages a person reads.
  for (const query of ["", "&bdp-format=markdown"]) {
    const markdown = await scope.send(`-/types?bdp-page-size=1${query}`);
    expect(markdown.headers.get("content-type")).toBe(MARKDOWN_TYPE);
    const text = await markdown.text();
    const { next = "" } = pageSchema.parse(frontMatterOf(text));
    expect(next.endsWith("?bdp-format=markdown")).toBe(query !== "");
    expect(text.endsWith(`[Next page](${next})\n`)).toBe(true);
    expect((await scope.send(next)).headers.get("content-type")).toBe(
      MARKDOWN_TYPE,
    );
    await expectProblem(
      await scope.send(`${next.split("?")[0] ?? ""}?bdp-format=json`),
      { status: 406, code: "not-acceptable" },
    );
  }
  for (const path of [
    "-/types?bdp-page-size=0",
    "-/types?bdp-page-size=1&bdp-page-size=1",
    `${scope.sample.id}?bdp-page-size=1`,
    "-/types?bdp-page-size=1&bdp-format=jsonl",
  ])
    await expectProblem(
      await scope.send(path),
      { status: 400, code: "invalid-parameter" },
      path,
    );
  // A size past every bound still means the largest page.
  const largest = await getPage(
    scope,
    `-/types?bdp-page-size=${"9".repeat(40)}`,
  );
  expect(largest.status).toBe(200);
  await expectProblem(await scope.send("-/pages/bm90LWEtdG9rZW4"), {
    status: 404,
    code: "resource-not-found",
  });
};

const listPages: Case = async (scope) => {
  const whole = await bodyOf(
    await getJson(scope, "-/list?includeSystem=true"),
    rows,
  );
  const paged = await walk(
    scope,
    await getPage(scope, "-/list?bdp-page-size=3&limit=7&includeSystem=true"),
    3,
  );
  expect(paged).toStrictEqual(whole.slice(0, 7));
};

const listPredicates: Case = async (scope) => {
  const { type } = scope.sample;
  const whole = await bodyOf(await getJson(scope, "-/list"), rows);
  const ofType = await bodyOf(
    await getJson(scope, `-/list?type=${encodeURIComponent(type)}`),
    rows,
  );
  expect(ofType).toStrictEqual(whole.filter((item) => item.type === type));
  expect(
    await walk(
      scope,
      await getPage(
        scope,
        `-/list?type=${encodeURIComponent(type)}&bdp-page-size=1`,
      ),
      1,
    ),
  ).toStrictEqual(ofType);
  expect(
    await (
      await getJson(
        scope,
        `-/list?type=${encodeURIComponent(type)}&body.absent=1`,
      )
    ).json(),
  ).toStrictEqual([]);
  for (const query of ["type=note&type=note", "body.=1", "title=x"])
    await expectProblem(
      await scope.send(`-/list?${query}`),
      { status: 400, code: "invalid-parameter" },
      query,
    );
};

// Only what a page can be read of offers one.
const unpagedCollections: Case = async (scope) => {
  for (const path of [
    `${scope.sample.id}/-/revisions`,
    "-/changes",
    "-/export",
  ]) {
    await expectProblem(
      await scope.send(`${path}?bdp-page-size=1`),
      { status: 400, code: "invalid-parameter" },
      path,
    );
    for (const accept of [PAGE_TYPE, "text/markdown"])
      await expectProblem(
        await scope.send(path, { headers: { accept } }),
        { status: 406, code: "not-acceptable" },
        `${path} ${accept}`,
      );
  }
};

const callPages: Case = async (scope) => {
  await createNote(scope, "result/one");
  await createNote(scope, "result/two");
  const request = {
    arguments: { where: [isNote(scope)] },
  };
  const whole = z
    .array(z.unknown())
    .parse(successOf(await call(scope, callPath("list"), request)));
  const paged = (accept: string) =>
    postJson(scope, `${callPath("list")}?bdp-page-size=1`, request, accept);
  const first = await paged(PAGE_TYPE);
  // What the Call settled is what its pages deliver, whatever happens since.
  await createNote(scope, "result/a-later-one");
  expect(await walk(scope, first, 1)).toStrictEqual(whole);
  // A size needs a page or Markdown asked for by name.
  for (const accept of [JSONL_TYPE, JSON_TYPE, "*/*"])
    await expectProblem(
      await paged(accept),
      { status: 400, code: "invalid-parameter" },
      accept,
    );
  // Reading on must never run a write again, so a write has no pages.
  await expectProblem(
    await postJson(
      scope,
      callPath("create"),
      { arguments: { ...scope.note, body: {} } },
      PAGE_TYPE,
    ),
    { status: 406, code: "not-acceptable" },
  );
};

const groupCounts: Case = async (scope) => {
  for (const [id, body] of [
    ["grouped/a", { rank: 0 }],
    ["grouped/b", { rank: 0 }],
    ["grouped/c", { rank: "0" }],
    ["grouped/d", { rank: null }],
    ["grouped/e", { rank: "" }],
    ["grouped/f", { rank: false }],
    ["grouped/g", {}],
  ] as const)
    await createNote(scope, id, { ...body, group: "g" });
  const where = {
    kind: "cond",
    condition: {
      kind: "compare",
      field: ["body", "group"],
      op: "eq",
      value: "g",
    },
  };
  const buckets = z
    .array(z.strictObject({ key: z.unknown(), count: z.int().positive() }))
    .parse(
      successOf(
        await stdlib(scope, "groupCount", { by: ["body", "rank"], where }),
      ),
    );
  expect(buckets).toHaveLength(5);
  expect(buckets).toEqual(
    expect.arrayContaining([
      { key: 0, count: 2 },
      { key: "0", count: 1 },
      { key: null, count: 2 },
      { key: "", count: 1 },
      { key: false, count: 1 },
    ]),
  );
  expect(
    await stdlib(scope, "groupCount", { by: ["body"], where }),
  ).toMatchObject({ outcome: { kind: "fault" } });
  await expectProblem(
    await postJson(scope, "sys/packages/stdlib/groupCount/-/call", {
      arguments: { by: [] },
    }),
    { status: 400, code: "invalid-parameter" },
  );
};

const ADA = "urn:people:ada";
const member = (
  scope: ConformanceScope,
  path: string,
  args: Readonly<Record<string, unknown>>,
  actor = ADA,
) =>
  call(scope, `sys/packages/${path}/-/call`, {
    arguments: args,
    provenance: {
      principals: [{ id: actor, displayName: "Worker" }],
    },
  });
const created = async (
  scope: ConformanceScope,
  type: string,
  id: string,
  body: Readonly<Record<string, unknown>>,
) =>
  successOf(
    await core(scope, "create", {
      type,
      body,
      requestedId: { kind: "exact", value: id },
    }),
  );
const work = { title: "Work", status: "open", priority: 1 };

const annotations: Case = async (scope) => {
  await created(scope, "Task", "work", work);
  const target = { id: "work" };
  const label = { refs: [target], labels: ["urgent"] };
  const applied = successOf(await member(scope, "annotation/addLabels", label));
  expect(applied).toHaveLength(1);
  expect(successOf(await member(scope, "annotation/addLabels", label))).toEqual(
    applied,
  );
  successOf(
    await member(scope, "annotation/addComment", { target, body: "First" }),
  );
  expect(
    successOf(await member(scope, "annotation/listComments", { ref: target })),
  ).toMatchObject([{ body: { author: ADA, body: "First" } }]);
  expect((await core(scope, "delete", { target })).outcome).toMatchObject({
    problem: { code: "referential-integrity" },
  });
  const retired = successOf(
    await core(scope, "delete", { target, cascade: true }),
  );
  expect(retired).toMatchObject({ cascadeRequired: true, dryRun: false });
  expect(successOf(await member(scope, "annotation/listComments", {}))).toEqual(
    [],
  );
};

const issueWorkflow: Case = async (scope) => {
  await created(scope, "Task", "first", work);
  await created(scope, "Task", "second", work);
  successOf(
    await member(scope, "issue/addDependency", {
      source: { id: "second" },
      target: { id: "first" },
    }),
  );
  expect(
    successOf(await member(scope, "issue/listReadyWork", {})),
  ).toMatchObject([{ id: { id: "first" } }]);
  expect(
    successOf(await member(scope, "issue/claimNextIssue", {})),
  ).toMatchObject({ id: { id: "first" }, body: { assignee: ADA } });
  const issue = { id: "first" };
  expect(
    (await member(scope, "issue/claimIssue", { issue }, "urn:people:bob"))
      .outcome,
  ).toEqual({ kind: "failure", error: { kind: "already-claimed" } });
  expect(
    (await member(scope, "issue/closeIssue", { issue: { id: "second" } }))
      .outcome,
  ).toEqual({
    kind: "failure",
    error: { kind: "direct-blockers", blockers: [issue] },
  });
  successOf(await member(scope, "issue/closeIssue", { issue }));
  expect((await show(scope, "second")).body).toMatchObject({
    ready: true,
    blockedByCount: 0,
  });
};

const memoryLinks: Case = async (scope) => {
  for (const id of ["old", "new"])
    successOf(
      await member(scope, "memory/remember", { title: id, key: { id } }),
    );
  const replace = { old: { id: "old" }, new: { id: "new" } };
  successOf(await member(scope, "memory/supersedeMemory", replace));
  expect(
    (await member(scope, "memory/supersedeMemory", replace)).outcome,
  ).toEqual({ kind: "failure", error: "existing-successor" });
  expect((await show(scope, "old")).body).toMatchObject({
    current: { id: "new" },
  });
  expect(
    successOf(
      await member(scope, "memory/getSuccessorChain", { root: { id: "old" } }),
    ),
  ).toEqual([{ ref: { id: "new" }, title: "new" }]);
};

export const cases: Readonly<Record<string, Case>> = {
  ...callCases,
  ...requestCases,
  "suite.format-control": formatControl,
  "suite.index-pages": indexPages,
  "suite.list-pages": listPages,
  "suite.list-predicates": listPredicates,
  "suite.unpaged-collections": unpagedCollections,
  "suite.call-pages": callPages,
  "suite.group-count": groupCounts,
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
  "suite.id-windows": idWindows,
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
  "suite.changes-epoch": changesEpoch,
  "suite.export": exportRound,
  "suite.import": importReport,
  "suite.import-history": importHistory,
  "suite.export-snapshot": exportSnapshot,
  "suite.unversioned-guard": unversionedGuard,
  "suite.query": stdlibQuery,
  "suite.annotations": annotations,
  "suite.issue-workflow": issueWorkflow,
  "suite.memory-links": memoryLinks,
};
