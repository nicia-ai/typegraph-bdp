import { expect } from "vitest";
import { z } from "zod";

import { jsonValueSchema, resourceSchema } from "../../src/contracts.ts";
import { readPin } from "./conformance-model.ts";
import {
  advertises,
  bodyOf,
  type Case,
  drain,
  expectProblem,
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

// Each primitive whose absence from `core` capabilities a request can witness,
// with a request that would invoke it on the sample. Pull is discovered per
// channel, so a scope without it answers its channel path as missing instead.
const primitives = {
  list: () => ["-/list"],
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
  call: (id: string) => [`${id}/-/call`, { method: "POST", body: "{}" }],
  cancel: (id: string) => [`${id}/-/cancel`, { method: "POST" }],
  export: () => ["-/export"],
  import: () => ["-/import", { method: "POST", body: "" }],
  push: () => ["sys/changes", { method: "POST", body: "" }],
} as const satisfies Readonly<
  Record<string, (id: string) => readonly [string, RequestInit?]>
>;

const discovery: Case = async (scope) => {
  const { base, profile, send } = scope;
  const changes = advertises(scope, "core.pull");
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
    storageClass: "intrinsic",
    body: profile.capabilities,
  });
  expect(capabilities.body).toStrictEqual(profile.capabilities);
  expect(response.headers.get("etag")).toBe(
    isVersioned(scope) ? `"${String(capabilities.id.rev)}"` : null,
  );
  expect(await (await send("bdp/openapi")).text()).toBe(scope.openapi);
  expect((await send(new URL("../outside", base).href)).status).toBe(404);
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
  const head = await send(sample.id, { method: "HEAD" });
  expect({ status: head.status, tag: head.headers.get("etag") }).toStrictEqual({
    status: 200,
    tag,
  });
  expect(await head.text()).toBe("");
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
  const { sample, send } = scope;
  const paths = [
    sample.id,
    ...(advertises(scope, "core.list") ? ["-/list"] : []),
    ...(advertises(scope, "core.revisions") ?
      [`${sample.id}/-/revisions`]
    : []),
    ...(advertises(scope, "core.pull") ? ["sys/changes"] : []),
  ];
  for (const path of paths) {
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
  const withBody = {
    id: resource.id,
    type: resource.type,
    body: resource.body,
  };
  for (const [selector, expected] of [
    ["include=/type", { id: resource.id, type: resource.type }],
    ["include=/body", withBody],
    ["include=body", withBody],
    [query("select", { include: ["/body"] }), withBody],
    ["omit=/body", withoutBody],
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
  const list = await bodyOf(
    await send("-/list?limit=5&include=/type"),
    projectedPage,
  );
  expect(list.items.length).toBeGreaterThan(0);
  for (const item of list.items)
    expect(Object.keys(item).toSorted()).toStrictEqual(["id", "type"]);
  await expectProblem(
    await send("-/list?include=/body&expand=author"),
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

const pages: Case = async (scope) => {
  const { sample, send, profile } = scope;
  const first = await bodyOf(await send("-/list?limit=1"), pageSchema);
  expect(first.items).toHaveLength(1);
  const after = encodeURIComponent(String(first.cursor));
  const second = await bodyOf(
    await send(`-/list?limit=1&after=${after}`),
    pageSchema,
  );
  expect(second.items.map(({ id }) => id.id)).not.toContain(
    first.items[0]?.id.id,
  );
  const byType = [{ kind: "is-type", type: sample.type }];
  const byField = [
    { kind: "compare", field: ["type"], op: "eq", value: sample.type },
  ];
  for (const where of [byType, byField]) {
    const typed = await drain(scope, `-/list?limit=1&${query("where", where)}`);
    expect(typed.map(({ id }) => id.id)).toContain(sample.id);
    for (const item of typed) expect(item.type).toBe(sample.type);
  }
  await expectProblem(
    await send(`-/list?${query("where", [{ kind: "has", field: ["title"] }])}`),
    invalidParameter,
    "a field outside the envelope",
  );
  const maxLimit = z
    .object({ core: z.object({ list: z.object({ maxLimit: z.int() }) }) })
    .parse(profile.capabilities).core.list.maxLimit;
  await expectProblem(await send(`-/list?limit=${String(maxLimit + 1)}`), {
    status: 400,
    code: "limit-exceeded",
  });
  // Snapshot reads are page-only and resume by cursor alone.
  const snapshots = [
    "-/list",
    ...(advertises(scope, "core.revisions") ?
      [`${sample.id}/-/revisions`]
    : []),
  ];
  for (const path of snapshots) {
    await expectProblem(await send(`${path}?from=2`), invalidParameter, path);
    await expectProblem(
      await send(`${path}?from=2&after=next`),
      { status: 400, code: "malformed-request" },
      path,
    );
    for (const format of ["jsonl", "sse"]) {
      await expectProblem(
        await send(`${path}?format=${format}`),
        invalidParameter,
        `${path} as ${format}`,
      );
      await expectProblem(
        await send(path, { headers: { format } }),
        invalidParameter,
        `${path} as ${format}`,
      );
    }
  }
  if (advertises(scope, "core.pull")) {
    const feed = await send("sys/changes?from=0&limit=2");
    expect(
      (await bodyOf(feed, z.looseObject({ cursor: z.string() }))).cursor,
    ).toBeTruthy();
    await expectProblem(await send("sys/changes?from=0&after=next"), {
      status: 400,
      code: "malformed-request",
    });
    if (!advertises(scope, "core.pull.selector"))
      await expectProblem(
        await send("sys/changes?from=0&include=/type"),
        invalidParameter,
      );
    if (!advertises(scope, "core.pull.sse"))
      await expectProblem(
        await send("sys/changes", { headers: { format: "sse" } }),
        invalidParameter,
      );
  }
};

const sortRefusal: Case = async (scope) => {
  const sort = query("sort", [{ field: ["body"], direction: "desc" }]);
  await expectProblem(await scope.send(`-/list?${sort}`), invalidParameter);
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
};
