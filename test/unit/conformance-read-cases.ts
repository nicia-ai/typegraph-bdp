import { expect } from "vitest";
import { z } from "zod";

import {
  channelDescriptorSchema,
  HTTP_STATUS,
  jsonValueSchema,
  resourceSchema,
} from "../../src/contracts.ts";
import { CORE_AUTHORITY } from "../../src/domain/authority.ts";
import { requireDefined } from "../../src/result.ts";
import type { ConformanceScope } from "./conformance-harnesses.ts";
import { coreSchema, readPin } from "./conformance-model.ts";
import {
  advertises,
  bodyOf,
  type Case,
  drain,
  expectProblem,
  hasChangefeed,
  invalidParameter,
  isVersioned,
  pageOf,
  pageSchema,
  query,
  read,
} from "./conformance-wire.ts";

const pin = readPin();
const MISSING_ID = "conformance/absent";
const unsupported = { status: 405, code: "capability-not-supported" } as const;
const notPullable = { status: 405, code: "channel-not-pullable" } as const;

// Each primitive whose absence from `core` capabilities a request can witness,
// with a request that would invoke it on the sample.
const primitives = {
  enumerate: () => ["-/enumerate"],
  create: () => [
    "-/create",
    { method: "POST", body: '{"type":"note","body":{}}' },
  ],
  put: (id: string) => [
    id,
    { method: "PUT", body: '{"type":"note","body":{}}' },
  ],
  patch: (id: string) => [
    id,
    {
      method: "PATCH",
      headers: { "content-type": "application/json-patch+json" },
      body: "[]",
    },
  ],
  delete: (id: string) => [id, { method: "DELETE" }],
  revisions: (id: string) => [`${id}/-/revisions`],
  pull: (id: string) => [`${id}/-/pull`],
  call: (id: string) => [`${id}/-/call`, { method: "POST", body: "{}" }],
  export: () => ["-/export"],
  import: () => ["-/import", { method: "POST", body: "" }],
  push: () => ["sys/changes/-/push", { method: "POST", body: "" }],
} as const satisfies Readonly<
  Record<string, (id: string) => readonly [string, RequestInit?]>
>;

// The reads a scope offers on the sample, beyond the point read itself.
const offeredReads = (scope: ConformanceScope): ReadonlyArray<string> => [
  scope.sample.id,
  ...(advertises(scope, "core.enumerate") ? ["-/enumerate"] : []),
  ...(advertises(scope, "core.revisions") ?
    [`${scope.sample.id}/-/revisions`]
  : []),
  ...(hasChangefeed(scope) ? ["sys/changes", "sys/changes/-/pull"] : []),
];

const discovery: Case = async (scope) => {
  const { base, profile, send } = scope;
  const changes = hasChangefeed(scope);
  const root = await send("");
  expect(root.status).toBe(200);
  const link = root.headers.get("link") ?? "";
  expect(link).toContain(`<${base}sys/capabilities>; rel="service-meta"`);
  expect(link).toContain(`<${base}bdp/openapi>; rel="service-desc"`);
  expect(link.includes(`<${base}sys/changes>`)).toBe(changes);
  expect(await bodyOf(root, jsonValueSchema)).toStrictEqual({
    version: pin.version,
    revision: pin.commit,
    scope: base,
    base,
    links: {
      serviceMeta: `${base}sys/capabilities`,
      serviceDesc: `${base}bdp/openapi`,
      ...(changes ? { changes: `${base}sys/changes` } : {}),
    },
  });
  const response = await send("sys/capabilities");
  const capabilities = await bodyOf(response, resourceSchema);
  expect(capabilities).toMatchObject({
    id: { id: "sys/capabilities" },
    type: "capabilities",
    authority: {
      scope: "uri",
      id: CORE_AUTHORITY.id,
      rev: pin.commit,
    },
    storageClass: "intrinsic",
    body: profile.capabilities,
  });
  expect(capabilities.body).toStrictEqual(profile.capabilities);
  // An intrinsic's rev validates its content, whatever the revision model.
  expect(capabilities.id.rev).toBeTruthy();
  expect(response.headers.get("etag")).toBe(`"${String(capabilities.id.rev)}"`);
  expect(await (await send("bdp/openapi")).text()).toBe(scope.openapi);
  // A sibling path sharing the base's prefix lies outside the scope, even
  // where its tail past that prefix names the sample.
  const sibling = `${base.slice(0, -1)}-${scope.sample.id}`;
  expect((await send(sibling)).status).toBe(404);
};

const pointRead: Case = async (scope) => {
  const { sample, send } = scope;
  const response = await send(sample.id);
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("application/json");
  expect(response.headers.get("BDP-Cause")).toBeTruthy();
  const caused = await send(sample.id, { headers: { "BDP-Cause": "caller" } });
  expect(caused.headers.get("BDP-Cause")).toBe("caller");
  const resource = await bodyOf(response, resourceSchema);
  expect(resource).toMatchObject({ id: { id: sample.id }, type: sample.type });
  const tag = response.headers.get("etag");
  for (const path of ["", "bdp/openapi", ...offeredReads(scope)]) {
    const summary = (reply: Response) => ({
      path,
      status: reply.status,
      etag: reply.headers.get("etag"),
      type: reply.headers.get("content-type"),
    });
    const head = await send(path, { method: "HEAD" });
    expect(summary(head)).toStrictEqual({
      ...summary(await send(path)),
      status: 200,
    });
    expect(await head.text()).toBe("");
  }
  // No package is installed, so the installed-package subtree holds nothing.
  expect((await send("sys/packages/local/reflect")).status).toBe(404);
  const headRefused = await send("-/create", { method: "HEAD" });
  expect(headRefused.status).toBe(405);
  expect(await headRefused.text()).toBe("");
  await expectProblem(await send(MISSING_ID), {
    status: 404,
    code: "resource-not-found",
  });
  expect((await send(`${sample.id}/-/unknown`)).status).toBe(404);
  const pinned = await send(`${sample.id}?revision=${String(resource.id.rev)}`);
  if (isVersioned(scope)) {
    expect(tag).toBe(`"${String(resource.id.rev)}"`);
    expect(await bodyOf(pinned, resourceSchema)).toStrictEqual(resource);
  } else {
    expect({ tag, rev: resource.id.rev }).toStrictEqual({
      tag: null,
      rev: undefined,
    });
    await expectProblem(pinned, invalidParameter);
  }
};

const unoffered: Case = async (scope) => {
  const before = await read(scope, scope.sample.id);
  const absent = Object.entries(primitives).filter(
    ([name]) => !advertises(scope, `core.${name}`),
  );
  for (const [name, request] of absent) {
    const [path, init] = request(scope.sample.id);
    await expectProblem(await scope.send(path, init), unsupported, name);
  }
  expect(await read(scope, scope.sample.id)).toStrictEqual(before);
};

const negotiation: Case = async (scope) => {
  const { send } = scope;
  for (const path of offeredReads(scope)) {
    for (const accept of [
      "application/json, text/event-stream;q=0",
      "text/event-stream;q=0.3, application/json;q=0.8",
      "APPLICATION/JSON",
      "*/*",
    ]) {
      const response = await send(path, { headers: { accept } });
      expect({ path, accept, status: response.status }).toStrictEqual({
        path,
        accept,
        status: 200,
      });
    }
    const refused = await send(path, {
      headers: { accept: "application/json;q=0, */*;q=1" },
    });
    expect({ path, status: refused.status }).toStrictEqual({
      path,
      status: 406,
    });
    // A served page and a refused transport share a URI, so caches must key
    // on the headers that chose between them.
    for (const response of [await send(path), refused]) {
      const varied = (response.headers.get("vary") ?? "")
        .split(",")
        .map((name) => name.trim().toLowerCase());
      const missing = ["accept", "transport"].filter(
        (name) => !varied.includes(name),
      );
      expect({ path, missing }).toStrictEqual({ path, missing: [] });
    }
  }
};

const selectorRefusals = [
  "include=/body&select=%7B%7D",
  "include=",
  "omit=/body/~2",
  "expand=author",
  query("select", { expand: ["author"] }),
  query("select", { include: "/body" }),
  query("select", { pick: ["/body"] }),
  "select=not-json",
];

const pointSelector: Case = async (scope) => {
  const { sample, send } = scope;
  const full = await send(sample.id);
  const tag = full.headers.get("etag");
  const resource = await bodyOf(full, resourceSchema);
  const { body: _body, ...withoutBody } = resource;
  const envelope = { id: resource.id, type: resource.type };
  const withBody = { ...envelope, body: resource.body };
  const pinned =
    isVersioned(scope) ? `revision=${String(resource.id.rev)}&` : "";
  for (const [selector, expected] of [
    ["include=/type", envelope],
    ["include=/body", withBody],
    ["include=body", withBody],
    ["include=/type,/body", withBody],
    ["include=/body&omit=/body,/metadata", envelope],
    [query("select", { include: ["/body"] }), withBody],
    [query("select", { include: ["/body"], omit: ["/body"] }), envelope],
    ["omit=/body", withoutBody],
    [`${pinned}omit=/body`, withoutBody],
    // A pointer that resolves nowhere selects and removes nothing.
    ["include=/absent", envelope],
    ["omit=/absent", resource],
  ] as const) {
    const projected = await send(`${sample.id}?${selector}`);
    expect({ selector, status: projected.status }).toStrictEqual({
      selector,
      status: 200,
    });
    expect(projected.headers.get("etag")).toBe(tag);
    expect(await bodyOf(projected, jsonValueSchema)).toStrictEqual(expected);
  }
  for (const selector of selectorRefusals)
    await expectProblem(
      await send(`${sample.id}?${selector}`),
      invalidParameter,
      selector,
    );
  expect(
    await bodyOf(
      await send("sys/capabilities?include=/storageClass"),
      jsonValueSchema,
    ),
  ).toStrictEqual({
    id: (await read(scope, "sys/capabilities")).id,
    type: "capabilities",
    storageClass: "intrinsic",
  });
};

// A projection keeps the members it selects, so its items need not be whole resources.
const projectedPage = pageOf(z.record(z.string(), z.unknown()));

const pageSelector: Case = async (scope) => {
  const { sample, send } = scope;
  const first = await bodyOf(
    await send("-/enumerate?limit=1&include=/type"),
    projectedPage,
  );
  expect(first.items).toHaveLength(1);
  // The projection travels once, on the opening request, and holds for every
  // window the channel serves.
  const rest = await bodyOf(
    await send(
      `${String(first.channel)}/-/pull?after=${encodeURIComponent(String(first.cursor))}`,
    ),
    projectedPage,
  );
  expect(rest.items.length).toBeGreaterThan(0);
  for (const item of [...first.items, ...rest.items])
    expect(Object.keys(item).toSorted()).toStrictEqual(["id", "type"]);
  await expectProblem(
    await send("-/enumerate?include=/body&expand=author"),
    invalidParameter,
  );
  if (advertises(scope, "core.revisions.selector=true")) {
    const history = await bodyOf(
      await send(
        `${sample.id}/-/revisions?${query("select", { omit: ["/body"] })}`,
      ),
      projectedPage,
    );
    expect(history.items.length).toBeGreaterThan(0);
    for (const item of history.items) expect(item).not.toHaveProperty("body");
    await expectProblem(
      await send(`${sample.id}/-/revisions?omit=~`),
      invalidParameter,
    );
  }
};

const directives = (response: Response): ReadonlyArray<string> =>
  (response.headers.get("cache-control") ?? "")
    .split(",")
    .map((directive) => directive.trim().toLowerCase());

const pages: Case = async (scope) => {
  const { sample, send, profile } = scope;
  // `transport` belongs to `pull`; an opening request does not read it.
  const opened = await send("-/enumerate?limit=1", {
    headers: { transport: "jsonl" },
  });
  expect(opened.status).toBe(HTTP_STATUS.OK);
  expect(directives(opened)).toContain("no-store");
  const first = await bodyOf(opened, pageSchema);
  expect(first.items).toHaveLength(1);
  const channel = requireDefined(
    first.channel,
    "A partial answer names a channel",
  );
  const after = encodeURIComponent(requireDefined(first.cursor, "cursor"));
  const second = await bodyOf(
    await send(`${channel}/-/pull?limit=1&after=${after}`),
    pageSchema,
  );
  expect(second.channel).toBeUndefined();
  expect(second.items.map(({ id }) => id.id)).not.toContain(
    first.items[0]?.id.id,
  );
  // The channel holds every match from the first, so a pull with no cursor
  // starts there, and its last window carries no cursor.
  const whole = await drain(scope, "-/enumerate");
  const fromStart = await drain(scope, "-/enumerate?limit=0");
  expect(fromStart.map(({ id }) => id.id)).toStrictEqual(
    whole.map(({ id }) => id.id),
  );
  const fitted = await bodyOf(await send("-/enumerate"), pageSchema);
  expect({ cursor: fitted.cursor, channel: fitted.channel }).toStrictEqual({
    cursor: undefined,
    channel: undefined,
  });
  const none = await bodyOf(await send("-/enumerate?limit=0"), pageSchema);
  expect({
    items: none.items,
    cursor: none.cursor,
    named: none.channel !== undefined,
  }).toStrictEqual({ items: [], cursor: undefined, named: true });
  const byType = [{ kind: "is-type", type: { type: sample.type } }];
  const byField = [
    { kind: "compare", field: ["type"], op: "eq", value: sample.type },
  ];
  for (const where of [byType, byField]) {
    const typed = await drain(
      scope,
      `-/enumerate?limit=1&${query("where", where)}`,
    );
    expect(typed.map(({ id }) => id.id)).toContain(sample.id);
    for (const item of typed) expect(item.type).toBe(sample.type);
  }
  await expectProblem(
    await send(
      `-/enumerate?${query("where", [{ kind: "has", field: ["title"] }])}`,
    ),
    invalidParameter,
    "a field outside the envelope",
  );
  const maxLimit = z
    .object({
      core: z.object({ enumerate: z.object({ maxLimit: z.int() }) }),
    })
    .parse(profile.capabilities).core.enumerate.maxLimit;
  // The advertised ceiling clamps a larger limit rather than refusing it.
  const clamped = await send(`-/enumerate?limit=${String(maxLimit + 1)}`);
  expect(clamped.status).toBe(HTTP_STATUS.OK);
  expect((await bodyOf(clamped, pageSchema)).items.length).toBeLessThanOrEqual(
    maxLimit,
  );
  await expectProblem(
    await send(`-/enumerate?${query("where", [{ kind: "has", field: [] }])}`),
    invalidParameter,
    "an empty field path",
  );
  await channelPulls(scope, channel);
  // An opening request carries its selection and a window size only: where
  // to resume belongs to the pull of the channel it names.
  const openings = [
    "-/enumerate",
    ...(advertises(scope, "core.revisions") ?
      [`${sample.id}/-/revisions`]
    : []),
  ];
  for (const path of openings) {
    await expectProblem(await send(`${path}?limit=-1`), invalidParameter, path);
    for (const control of ["from=2", "after=next"])
      await expectProblem(
        await send(`${path}?${control}`),
        { status: 400, code: "malformed-request" },
        `${path}?${control}`,
      );
  }
  if (hasChangefeed(scope)) {
    const feed = await send("sys/changes/-/pull?from=0&limit=2");
    expect(
      (await bodyOf(feed, z.looseObject({ cursor: z.string() }))).cursor,
    ).toBeTruthy();
    await expectProblem(await send("sys/changes/-/pull?from=0&after=next"), {
      status: 400,
      code: "malformed-request",
    });
    if (!advertises(scope, "core.pull.selector"))
      await expectProblem(
        await send("sys/changes/-/pull?from=0&include=/type"),
        invalidParameter,
      );
  }
};

// A pull of a channel an enumeration opened: its descriptor, the transports it
// refuses, and the cursors and tokens it never issued.
async function channelPulls(
  scope: ConformanceScope,
  channel: string,
): Promise<void> {
  const { send } = scope;
  const shown = await send(channel);
  expect(directives(shown)).toContain("no-store");
  const descriptor = await bodyOf(shown, channelDescriptorSchema);
  expect(descriptor).toMatchObject({
    id: { id: channel },
    type: "channel",
    storageClass: "ephemeral",
    authority: { scope: "uri", id: CORE_AUTHORITY.id },
    body: { direction: "source", finite: true },
  });
  expect(
    coreSchema("Channel").safeParse(descriptor.body).error,
  ).toBeUndefined();
  for (const transport of ["jsonl", "sse"]) {
    if (advertises(scope, `core.pull.${transport}`)) continue;
    await expectProblem(
      await send(`${channel}/-/pull`, { headers: { transport } }),
      invalidParameter,
      `${channel} as ${transport}`,
    );
  }
  // The header and the query are one parameter, so two values conflict.
  await expectProblem(
    await send(`${channel}/-/pull?transport=jsonl`, {
      headers: { transport: "page" },
    }),
    invalidParameter,
    "conflicting transport values",
  );
  for (const refused of ["from=1", "where=[]", "include=/type"])
    await expectProblem(
      await send(`${channel}/-/pull?${refused}`),
      invalidParameter,
      refused,
    );
  await expectProblem(
    await send(`${channel}/-/pull?after=not-a-cursor`),
    invalidParameter,
    "a cursor the channel never issued",
  );
  for (const forged of [
    "sys/enumerations/not-a-token",
    `sys/enumerations/${Buffer.from("{}").toString("base64url")}`,
  ]) {
    await expectProblem(
      await send(`${forged}/-/pull`),
      { status: 404, code: "resource-not-found" },
      forged,
    );
    await expectProblem(
      await send(forged),
      { status: 404, code: "resource-not-found" },
      forged,
    );
  }
  expect((await send(channel, { method: "DELETE" })).status).toBe(405);
}

const sortRefusal: Case = async (scope) => {
  const sort = query("sort", [{ field: ["body"], direction: "desc" }]);
  await expectProblem(
    await scope.send(`-/enumerate?${sort}`),
    invalidParameter,
  );
};

const conditionalGet: Case = async (scope) => {
  const { send } = scope;
  const path = "sys/capabilities";
  const tag = z.string().parse((await send(path)).headers.get("etag"));
  const revalidate = (target: string, condition: string) =>
    send(target, { headers: { "If-None-Match": condition } });
  for (const condition of [tag, `"another,tag", W/${tag}`, "*"]) {
    const cached = await revalidate(path, condition);
    expect(cached.status).toBe(304);
    expect(cached.headers.get("etag")).toBe(tag);
    expect(cached.headers.has("BDP-Cause")).toBe(true);
    expect(cached.headers.has("BDP-Transaction")).toBe(false);
    expect(await cached.text()).toBe("");
  }
  expect((await revalidate(path, '"stale"')).status).toBe(200);
  expect((await revalidate(MISSING_ID, "*")).status).toBe(404);
};

// An intrinsic's rev validates its current representation and names no
// revision: it is neither pinned nor paged through, whichever rev is named.
const intrinsicHistory: Case = async (scope) => {
  const { send } = scope;
  const { rev } = (await read(scope, "sys/capabilities")).id;
  for (const revision of [rev ?? "current", "former"])
    await expectProblem(
      await send(`sys/capabilities?revision=${revision}`),
      invalidParameter,
      revision,
    );
  if (advertises(scope, "core.revisions"))
    await expectProblem(
      await send("sys/capabilities/-/revisions"),
      invalidParameter,
    );
};

const allowed = (response: Response): ReadonlyArray<string> =>
  (response.headers.get("allow") ?? "")
    .split(",")
    .map((method) => method.trim())
    .filter((method) => method !== "")
    .toSorted();

// Every 405 names, in Allow, the methods its path serves: the reads and
// writes the scope advertises there, and the CORS preflight every path answers.
const methodAllow: Case = async (scope) => {
  const { sample, send } = scope;
  const reads = ["GET", "HEAD"];
  const offered = (name: string, methods: ReadonlyArray<string>) =>
    advertises(scope, `core.${name}`) ? methods : [];
  const paths = [
    ["", "DELETE", reads],
    ["bdp/openapi", "POST", reads],
    ["-/enumerate", "POST", offered("enumerate", reads)],
    ["-/create", "GET", offered("create", ["POST"])],
    [`${sample.id}/-/revisions`, "POST", offered("revisions", reads)],
    [`${sample.id}/-/pull`, "POST", offered("pull", reads)],
    ["-/export", "GET", []],
    [
      sample.id,
      "POST",
      [
        ...reads,
        ...offered("put", ["PUT"]),
        ...offered("patch", ["PATCH"]),
        ...offered("delete", ["DELETE"]),
      ],
    ],
  ] as const;
  for (const [path, method, methods] of paths) {
    const refused = await send(path, { method });
    expect({ path, method, status: refused.status }).toStrictEqual({
      path,
      method,
      status: 405,
    });
    expect({ path, method, allow: allowed(refused) }).toStrictEqual({
      path,
      method,
      allow: ["OPTIONS", ...methods].toSorted(),
    });
  }
};

// `transport` is a parameter of `pull` only, carried by a header whose query
// spelling selects the same pattern. A bare path is always `show`: it serves
// JSON only and takes no feed controls. A pull through the fence of a stored
// resource that is not a source channel refuses it, and a scope without Pull
// refuses the primitive.
const transportQuery: Case = async (scope) => {
  const { sample, send } = scope;
  const plain = await send(sample.id);
  const reply = async (response: Response) => ({
    status: response.status,
    etag: response.headers.get("etag"),
    body: await response.text(),
  });
  const expected = await reply(plain);
  for (const transport of ["page", "jsonl", "sse"])
    expect({
      transport,
      shown: await reply(await send(sample.id, { headers: { transport } })),
    }).toStrictEqual({ transport, shown: expected });
  await expectProblem(await send(`${sample.id}?transport=page`), {
    status: 400,
    code: "malformed-request",
  });
  await expectProblem(await send(`${sample.id}?limit=1`), {
    status: 400,
    code: "malformed-request",
  });
  await expectProblem(
    await send(`${sample.id}/-/pull`),
    advertises(scope, "core.pull") ? notPullable : unsupported,
  );
  if (!hasChangefeed(scope)) return;
  const feed = "sys/changes/-/pull?from=0";
  const byHeader = await reply(
    await send(feed, { headers: { transport: "page" } }),
  );
  expect(await reply(await send(`${feed}&transport=page`))).toStrictEqual(
    byHeader,
  );
  expect(await reply(await send(feed))).toStrictEqual(byHeader);
  for (const transport of ["jsonl", "sse"]) {
    if (advertises(scope, `core.pull.${transport}`)) continue;
    await expectProblem(
      await send(`${feed}&transport=${transport}`),
      invalidParameter,
      transport,
    );
  }
  await expectProblem(await send(`${MISSING_ID}/-/pull`), {
    status: 404,
    code: "resource-not-found",
  });
  const descriptor = await bodyOf(await send("sys/changes"), resourceSchema);
  expect(descriptor).toMatchObject({
    id: { id: "sys/changes" },
    type: "channel",
    body: { direction: "source", memberName: "sys/changes" },
  });
  expect(
    coreSchema("Channel").safeParse(descriptor.body).error,
  ).toBeUndefined();
  await expectProblem(await send("sys/changes?from=0"), {
    status: 400,
    code: "malformed-request",
  });
};

export const readCases: Readonly<Record<string, Case>> = {
  "wire.discovery": discovery,
  "wire.read": pointRead,
  "wire.unoffered": unoffered,
  "wire.accept": negotiation,
  "wire.selector": pointSelector,
  "wire.selector-pages": pageSelector,
  "wire.pages": pages,
  "wire.sort-refusal": sortRefusal,
  "wire.conditional-get": conditionalGet,
  "wire.intrinsic-history": intrinsicHistory,
  "wire.method-allow": methodAllow,
  "wire.transport-query": transportQuery,
};
