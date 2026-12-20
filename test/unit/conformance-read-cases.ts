import { expect } from "vitest";
import { z } from "zod";

import {
  changeEventSchema,
  HTTP_STATUS,
  jsonValueSchema,
  resourceSchema,
} from "../../src/contracts.ts";
import { CORE_AUTHORITY } from "../../src/domain/authority.ts";
import { requireDefined } from "../../src/result.ts";
import type { ConformanceScope } from "./conformance-harnesses.ts";
import { readPin } from "./conformance-model.ts";
import {
  advertises,
  bodyOf,
  type Case,
  drain,
  expectProblem,
  hasChangefeed,
  invalidParameter,
  isVersioned,
  linesOf,
  pageOf,
  pageSchema,
  query,
  read,
} from "./conformance-wire.ts";

const { served } = readPin();
const MISSING_ID = "conformance/absent";
const unsupported = { status: 405, code: "capability-not-supported" } as const;
const notAcceptable = { status: 406, code: "not-acceptable" } as const;
const malformedRequest = { status: 400, code: "malformed-request" } as const;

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
  changes: () => ["-/changes"],
  call: (id: string) => [`${id}/-/call`, { method: "POST", body: "{}" }],
  export: () => ["-/export"],
  import: () => ["-/import", { method: "POST", body: "" }],
} as const satisfies Readonly<
  Record<string, (id: string) => readonly [string, RequestInit?]>
>;

// The JSON reads a scope offers on the sample: the point read, and the pages
// it offers.
const jsonReads = (scope: ConformanceScope): ReadonlyArray<string> => [
  scope.sample.id,
  ...(advertises(scope, "core.enumerate") ? ["-/enumerate"] : []),
  ...(advertises(scope, "core.revisions") ?
    [`${scope.sample.id}/-/revisions`]
  : []),
];

const discovery: Case = async (scope) => {
  const { base, profile, send } = scope;
  const changes = hasChangefeed(scope);
  const root = await send("");
  expect(root.status).toBe(200);
  const link = root.headers.get("link") ?? "";
  expect(link).toContain(`<${base}sys/capabilities>; rel="service-meta"`);
  // The body has no relation for the OpenAPI description; only the header names it.
  expect(link).toContain(
    `<${base}bdp/openapi>; rel="service-desc"; type="application/openapi+json"`,
  );
  expect(
    link.includes(`<${base}-/changes>; rel="tag:bdp.dev,2026:rel/changes"`),
  ).toBe(changes);
  expect(await bodyOf(root, jsonValueSchema)).toStrictEqual({
    version: served.version,
    revision: served.commit,
    scope: base,
    base,
    links: {
      serviceMeta: `${base}sys/capabilities`,
      ...(changes ? { changes: `${base}-/changes` } : {}),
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
      rev: served.commit,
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
  for (const path of [
    "",
    "bdp/openapi",
    ...jsonReads(scope),
    ...(hasChangefeed(scope) ? ["-/changes"] : []),
  ]) {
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
  // Core retired pull and push, so neither names an action any longer.
  for (const action of ["unknown", "pull", "push"])
    expect((await send(`${sample.id}/-/${action}`)).status).toBe(404);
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

const varies = (response: Response): ReadonlyArray<string> =>
  (response.headers.get("vary") ?? "")
    .split(",")
    .map((name) => name.trim().toLowerCase());

const negotiation: Case = async (scope) => {
  const { send } = scope;
  for (const path of jsonReads(scope)) {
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
    // A served read and a refused one share a URI, so caches key on Accept,
    // and on the cause each reflects.
    for (const response of [await send(path), refused])
      expect({ path, varies: varies(response) }).toStrictEqual({
        path,
        varies: ["accept", "bdp-cause"],
      });
    await expectProblem(refused, notAcceptable, path);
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
  // A cursor carries the projection, whether the next page repeats it, in
  // either of its encodings, or sends `after` alone.
  const after = `after=${encodeURIComponent(requireDefined(first.cursor, "cursor"))}`;
  const pages = [first];
  for (const repeated of [
    "",
    "&include=/type",
    `&${query("select", { include: ["/type"] })}`,
  ])
    pages.push(
      await bodyOf(
        await send(`-/enumerate?limit=1&${after}${repeated}`),
        projectedPage,
      ),
    );
  for (const page of pages) {
    expect(page.items).toHaveLength(1);
    for (const item of page.items)
      expect(Object.keys(item).toSorted()).toStrictEqual(["id", "type"]);
  }
  for (const differing of [
    "include=/body",
    "omit=/type",
    query("select", { omit: ["/body"] }),
  ])
    await expectProblem(
      await send(`-/enumerate?${after}&${differing}`),
      invalidParameter,
      differing,
    );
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
  const opened = await send("-/enumerate?limit=1");
  expect(opened.status).toBe(HTTP_STATUS.OK);
  expect(directives(opened)).toContain("no-store");
  const first = await bodyOf(opened, pageSchema);
  expect(first.items).toHaveLength(1);
  const after = `after=${encodeURIComponent(requireDefined(first.cursor, "A partial page carries a cursor"))}`;
  // A page continues at its own URL, and the next one starts past the last.
  const second = await send(`-/enumerate?limit=1&${after}`);
  expect(directives(second)).toContain("no-store");
  expect(
    (await bodyOf(second, pageSchema)).items.map(({ id }) => id.id),
  ).not.toContain(first.items[0]?.id.id);
  const whole = await drain(scope, "-/enumerate");
  const paged = await drain(scope, "-/enumerate?limit=1");
  expect(paged.map(({ id }) => id.id)).toStrictEqual(
    whole.map(({ id }) => id.id),
  );
  const fitted = await bodyOf(await send("-/enumerate"), pageSchema);
  expect(fitted.cursor).toBeUndefined();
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
  await carriedSelection(scope, byType);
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
  const reads = [
    "-/enumerate",
    ...(advertises(scope, "core.revisions") ?
      [`${sample.id}/-/revisions`]
    : []),
  ];
  for (const path of reads) {
    for (const refused of ["limit=0", "limit=-1", "after=", "after=next"])
      await expectProblem(
        await send(`${path}?${refused}`),
        invalidParameter,
        `${path}?${refused}`,
      );
    for (const retired of ["from=2", "transport=page"])
      await expectProblem(
        await send(`${path}?${retired}`),
        malformedRequest,
        `${path}?${retired}`,
      );
  }
  // A cursor continues only the read it came from.
  if (advertises(scope, "core.revisions"))
    await expectProblem(
      await send(`${sample.id}/-/revisions?${after}`),
      invalidParameter,
      "an enumeration cursor on a history",
    );
};

// A cursor carries the filter its first page read: `after` alone continues
// it, the same filter repeated continues it, and a different one is refused.
// Every resource has a type, so the filter matches more than one page.
async function carriedSelection(
  scope: ConformanceScope,
  other: unknown,
): Promise<void> {
  const { send } = scope;
  const typed = [{ kind: "has", field: ["type"] }];
  const filtered = `-/enumerate?limit=1&${query("where", typed)}`;
  const first = await bodyOf(await send(filtered), pageSchema);
  const after = `after=${encodeURIComponent(requireDefined(first.cursor, "A filter matching every resource pages"))}`;
  const ids = (items: ReadonlyArray<{ id: { id: string } }>) =>
    items.map(({ id }) => id.id);
  const rest = ids(await drain(scope, `-/enumerate?limit=1&${after}`));
  expect(rest).toStrictEqual(ids(await drain(scope, `${filtered}&${after}`)));
  expect([...ids(first.items), ...rest]).toStrictEqual(
    ids(await drain(scope, filtered)),
  );
  await expectProblem(
    await send(`-/enumerate?${query("where", other)}&${after}`),
    invalidParameter,
    "a different filter",
  );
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
    ["-/changes", "POST", offered("changes", reads)],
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

// A bare path is always `show`: it takes no page or change controls, and the
// change log is no resource there.
const showOnly: Case = async (scope) => {
  const { sample, send } = scope;
  for (const control of ["limit=1", "after=1", "transport=page"])
    await expectProblem(
      await send(`${sample.id}?${control}`),
      malformedRequest,
      control,
    );
  await expectProblem(await send("sys/changes"), {
    status: 404,
    code: "resource-not-found",
  });
};

// The change log: JSON Lines by default, every event after an ordinal through
// the head, or the first `limit` of them, never cached, and refused in any
// format it does not offer.
const changeLog: Case = async (scope) => {
  const { send } = scope;
  if (!hasChangefeed(scope)) return;
  const whole = await send("-/changes");
  expect(directives(whole)).toContain("no-store");
  expect(varies(whole)).toStrictEqual(["accept", "bdp-cause"]);
  const events = await linesOf(whole, changeEventSchema);
  expect(events.length).toBeGreaterThan(0);
  const ordinals = events.map((event) => event.ordinal);
  expect(ordinals).toStrictEqual(ordinals.toSorted((a, b) => a - b));
  expect(new Set(ordinals).size).toBe(ordinals.length);
  const [first] = ordinals;
  const head = ordinals.at(-1) ?? 0;
  expect(
    await linesOf(
      await send(`-/changes?after=${String(head)}`),
      changeEventSchema,
    ),
  ).toStrictEqual([]);
  expect(
    await linesOf(
      await send(`-/changes?after=${String(head + 1)}`),
      changeEventSchema,
    ),
  ).toStrictEqual([]);
  expect(
    await linesOf(await send("-/changes?after=0&limit=1"), changeEventSchema),
  ).toStrictEqual(events.slice(0, 1));
  expect(
    await linesOf(
      await send(`-/changes?after=${String(first)}`),
      changeEventSchema,
    ),
  ).toStrictEqual(events.slice(1));
  for (const accept of ["*/*", "application/*", "application/jsonl"])
    expect(
      await linesOf(
        await send("-/changes", { headers: { accept } }),
        changeEventSchema,
      ),
    ).toStrictEqual(events);
  const live = advertises(scope, "core.changes.sse=true");
  for (const accept of [
    "application/json",
    "text/plain",
    ...(live ? [] : ["text/event-stream"]),
  ])
    await expectProblem(
      await send("-/changes", { headers: { accept } }),
      notAcceptable,
      accept,
    );
  for (const refused of ["limit=0", "limit=-1", "after=-1", "after=next"])
    await expectProblem(
      await send(`-/changes?${refused}`),
      invalidParameter,
      refused,
    );
  for (const unknown of ["from=1", "where=[]", "include=/type"])
    await expectProblem(
      await send(`-/changes?${unknown}`),
      malformedRequest,
      unknown,
    );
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
  "wire.show-only": showOnly,
  "wire.changes": changeLog,
};
