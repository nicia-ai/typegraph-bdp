import { expect } from "vitest";

import {
  changeEventSchema,
  deleteResultSchema,
  resourceRefSchema,
  resourceSchema,
} from "../../src/contracts.ts";
import { CORE_AUTHORITY } from "../../src/domain/authority.ts";
import { requireDefined } from "../../src/result.ts";
import { limitCases } from "./conformance-limit-cases.ts";
import {
  advertises,
  bodyOf,
  type Case,
  drain,
  expectProblem,
  feedHead,
  hasChangefeed,
  invalidParameter,
  isVersioned,
  json,
  linesOf,
  pageSchema,
  query,
  read,
} from "./conformance-wire.ts";

const PATCH_MEDIA_TYPE = "application/json-patch+json";
const escapedId = "folder/%2D/example:one";
const decodedId = "folder/-/example:one";
const malformedRequest = { status: 400, code: "malformed-request" } as const;
const notAnObject = {
  status: 400,
  code: "validation-failed",
  detail: "metadata: Invalid input: expected object",
} as const;
const note = (body: unknown) => ({
  method: "PUT",
  ...json({ type: "note", body }),
});
const tagOf = (response: Response): string =>
  requireDefined(response.headers.get("etag") ?? undefined, "ETag missing");

const fence: Case = async (scope) => {
  const { send } = scope;
  expect((await send(escapedId, note({ title: "Fenced" }))).status).toBe(200);
  expect((await read(scope, escapedId)).id.id).toBe(decodedId);
  expect((await send(decodedId)).status).toBe(404);
  expect((await send(`${escapedId}/-/unknown`)).status).toBe(404);
  if (advertises(scope, "core.revisions")) {
    const history = await send(`${escapedId}/-/revisions?limit=1`);
    expect((await bodyOf(history, pageSchema)).items[0]?.id.id).toBe(decodedId);
  }
  // The reserved roots, the installed-package subtree among them, take no
  // client writes, whether named by the URL or proposed to create.
  for (const reserved of ["sys/packages/local/note", "sys/note", "bdp/note"]) {
    await expectProblem(
      await send(reserved, note({ title: "Reserved" })),
      invalidParameter,
      `put ${reserved}`,
    );
    if (advertises(scope, "core.patch"))
      await expectProblem(
        await send(reserved, {
          method: "PATCH",
          headers: { "Content-Type": PATCH_MEDIA_TYPE },
          body: "[]",
        }),
        invalidParameter,
        `patch ${reserved}`,
      );
    if (advertises(scope, "core.delete"))
      await expectProblem(
        await send(reserved, { method: "DELETE" }),
        invalidParameter,
        `delete ${reserved}`,
      );
    if (advertises(scope, "core.create.clientProposedId"))
      await expectProblem(
        await send("-/create", {
          method: "POST",
          ...json({
            type: "note",
            body: {},
            requestedId: { kind: "exact", value: reserved },
          }),
        }),
        invalidParameter,
        `create ${reserved}`,
      );
  }
};

const create: Case = async (scope) => {
  const { base, send } = scope;
  const payload = {
    type: "issue/task",
    body: { title: "Check the wire" },
    requestedId: { kind: "exact", value: escapedId },
  };
  const request = (): RequestInit => ({
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "BDP-Cause": "caller-cause",
      "BDP-Provenance": '{"message":"seed"}',
      "BDP-Metadata": '{"process":"test"}',
      "Idempotency-Key": "replay",
    },
    body: JSON.stringify(payload),
  });
  const response = await send("-/create", request());
  expect(response.status).toBe(201);
  expect(response.headers.get("location")).toBe(
    `${base}folder/%2D/example%3Aone`,
  );
  expect(response.headers.get("BDP-Cause")).toBe("caller-cause");
  expect(response.headers.get("BDP-Transaction")).toBeTruthy();
  const ref = await bodyOf(response, resourceRefSchema);
  expect(ref.id).toBe(decodedId);
  expect(response.headers.get("etag")).toBe(
    isVersioned(scope) ? `"${String(ref.rev)}"` : null,
  );
  const replay = await send("-/create", request());
  expect(await bodyOf(replay, resourceRefSchema)).toStrictEqual(ref);
  expect(await read(scope, escapedId)).toMatchObject({
    type: payload.type,
    body: payload.body,
    provenance: { message: "seed" },
  });
  await expectProblem(
    await send("-/create", {
      method: "POST",
      ...json({
        ...payload,
        requestedId: { kind: "exact", value: "folder/-/bare" },
      }),
    }),
    invalidParameter,
  );
};

const createInput: Case = async (scope) => {
  for (const body of [
    '{"type":"issue","body":{},"__proto__":{"polluted":true}}',
    '{"type":"issue","body":{},"id":{"id":"owned"}}',
  ]) {
    await expectProblem(
      await scope.send("-/create", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      }),
      invalidParameter,
      body,
    );
  }
  expect((await scope.send("owned")).status).toBe(404);
};

const put: Case = async (scope) => {
  const { send } = scope;
  const absent = { "If-None-Match": "*", "content-type": "application/json" };
  const created = await send("guarded", {
    method: "PUT",
    headers: absent,
    body: JSON.stringify({ type: "note", body: { title: "Check the wire" } }),
  });
  expect(created.status).toBe(200);
  await expectProblem(
    await send("guarded", {
      method: "PUT",
      headers: absent,
      body: '{"type":"note","body":{}}',
    }),
    { status: 409, code: "identity-taken" },
  );
  const precondition = (value: string) =>
    query("precondition", [
      { kind: "compare", field: ["body", "title"], op: "eq", value },
    ]);
  await expectProblem(
    await send(`guarded?${precondition("Other")}`, note({ title: "Changed" })),
    { status: 412, code: "precondition-failed" },
  );
  const current = await read(scope, "guarded");
  const updated = await send(`guarded?${precondition("Check the wire")}`, {
    method: "PUT",
    headers: {
      "content-type": "application/json",
      ...(isVersioned(scope) ? { "If-Match": tagOf(created) } : {}),
    },
    body: JSON.stringify({
      ...current,
      body: { title: "Changed" },
      retired: true,
    }),
  });
  expect(updated.status).toBe(200);
  const after = await read(scope, "guarded");
  expect(after.body).toStrictEqual({ title: "Changed" });
  expect(after.retired).not.toBe(true);
  if (advertises(scope, "core.put.ifRevision")) {
    await expectProblem(
      await send("guarded", {
        ...note({}),
        headers: { "If-Match": '"stale"', "content-type": "application/json" },
      }),
      { status: 412, code: "revision-mismatch" },
    );
  }
  if (advertises(scope, "core.patch.ifRevision")) {
    await expectProblem(
      await send("guarded", {
        method: "PATCH",
        headers: { "If-Match": '"stale"', "Content-Type": PATCH_MEDIA_TYPE },
        body: '[{"op":"replace","path":"/body/title","value":"Stale"}]',
      }),
      { status: 412, code: "revision-mismatch" },
    );
  }
  await expectProblem(
    await send("guarded", {
      method: "PUT",
      headers: { "If-Match": '"r1"', "If-None-Match": "*" },
      body: '{"type":"note","body":{}}',
    }),
    invalidParameter,
    "contradictory revision guards",
  );
  for (const method of ["PUT", "PATCH", "DELETE"].filter((name) =>
    advertises(scope, `core.${name.toLowerCase()}`),
  ))
    await expectProblem(
      await send("guarded", { method, headers: { "Idempotency-Key": "k" } }),
      malformedRequest,
      `a replay key on ${method}`,
    );
  for (const metadata of ['"x"', "[]", "null", "3"]) {
    const refused = await send("guarded", {
      method: "PUT",
      body: `{"type":"note","body":{},"metadata":${metadata}}`,
    });
    await expectProblem(refused, notAnObject, metadata);
  }
  await expectProblem(
    await send("guarded", {
      method: "PUT",
      headers: { "BDP-Metadata": "[1]" },
      body: '{"type":"note","body":{}}',
    }),
    invalidParameter,
    "BDP-Metadata that is not an object",
  );
  // A scope advertising `revive: false` refuses a revive, as any declared
  // option advertised `false`, instead of running an ordinary put.
  if (advertises(scope, "core.put.revive=false"))
    for (const revive of ["true", "yes"])
      await expectProblem(
        await send(`guarded?revive=${revive}`, note({ title: "Revived" })),
        invalidParameter,
        `revive=${revive}`,
      );
  expect(await read(scope, "guarded")).toStrictEqual(after);
  expect(
    (await send("unrevived?revive=false", note({ title: "Plain" }))).status,
  ).toBe(200);
};

const patch: Case = async (scope) => {
  const { send, sample } = scope;
  const before = await read(scope, sample.id);
  const operations =
    '[{"op":"replace","path":"/body/title","value":"Changed"}]';
  for (const mediaType of [undefined, "application/merge-patch+json"]) {
    const response = await send(sample.id, {
      method: "PATCH",
      body: new TextEncoder().encode(operations),
      ...(mediaType === undefined ?
        {}
      : { headers: { "Content-Type": mediaType } }),
    });
    await expectProblem(response, {
      status: 415,
      code: "unsupported-media-type",
    });
  }
  await expectProblem(
    await send(sample.id, {
      method: "PATCH",
      headers: { "Content-Type": PATCH_MEDIA_TYPE, "If-None-Match": "*" },
      body: operations,
    }),
    malformedRequest,
  );
  await expectProblem(
    await send(sample.id, {
      method: "PATCH",
      headers: { "Content-Type": PATCH_MEDIA_TYPE },
      body: "{}",
    }),
    malformedRequest,
  );
  // A failed test operation is a state precondition the resource does not meet.
  await expectProblem(
    await send(sample.id, {
      method: "PATCH",
      headers: { "Content-Type": PATCH_MEDIA_TYPE },
      body: JSON.stringify([
        { op: "test", path: "/body", value: { unmatched: true } },
        { op: "replace", path: "/body", value: "Changed" },
      ]),
    }),
    { status: 412, code: "precondition-failed" },
  );
  expect(await read(scope, sample.id)).toStrictEqual(before);
};

const deletion: Case = async (scope) => {
  const { send } = scope;
  expect((await send("doomed", note({ title: "Doomed" }))).status).toBe(200);
  const preview = await send("doomed?dryRun=true", { method: "DELETE" });
  expect(preview.status).toBe(200);
  expect(preview.headers.get("etag")).toBeNull();
  expect(preview.headers.get("BDP-Transaction")).toBeNull();
  expect(await bodyOf(preview, deleteResultSchema)).toStrictEqual({
    cascaded: [],
    dryRun: true,
  });
  await read(scope, "doomed");
  const result = await send("doomed", { method: "DELETE" });
  expect(result.status).toBe(200);
  expect(result.headers.get("BDP-Transaction")).toBeTruthy();
  const outcome = await bodyOf(result, deleteResultSchema);
  expect(outcome).toMatchObject({ cascaded: [], dryRun: false });
  expect(result.headers.get("etag")).toBe(
    isVersioned(scope) ? `"${String(outcome.rev)}"` : null,
  );
  const repeated = await send("doomed", { method: "DELETE" });
  expect(repeated.status).toBe(200);
  expect(repeated.headers.get("etag")).toBe(result.headers.get("etag"));
  expect(repeated.headers.get("BDP-Transaction")).toBeNull();
  expect(await bodyOf(repeated, deleteResultSchema)).toStrictEqual(outcome);
  const permanent = advertises(scope, "scope.idModel=permanent");
  await expectProblem(
    await send("doomed"),
    permanent ?
      { status: 410, code: "resource-erased" }
    : { status: 404, code: "resource-not-found" },
  );
};

const numbers: Case = async (scope) => {
  const { send } = scope;
  const original = await send("size", {
    method: "PUT",
    body: '{"type":"note","body":9007199254740992}',
  });
  expect(original.status).toBe(200);
  const head = hasChangefeed(scope) ? await feedHead(scope) : undefined;
  for (const number of [
    "9007199254740993",
    "0.10000000000000001",
    "1e-999",
    "1e999",
  ]) {
    // Metadata keeps its values exactly as a body does, in either carrier.
    for (const [carrier, init] of [
      ["body", { body: '{"type":"note","body":' + number + "}" }],
      [
        "metadata",
        { body: '{"type":"note","body":1,"metadata":{"n":' + number + "}}" },
      ],
      [
        "BDP-Metadata",
        {
          body: '{"type":"note","body":1}',
          headers: { "BDP-Metadata": '{"n":' + number + "}" },
        },
      ],
    ] as const) {
      const refused = await send("size", { method: "PUT", ...init });
      await expectProblem(
        refused,
        { status: 400, code: "validation-failed" },
        `${number} in ${carrier}`,
      );
      expect(refused.headers.has("BDP-Transaction")).toBe(false);
    }
  }
  expect((await send("size")).headers.get("ETag")).toBe(
    original.headers.get("ETag"),
  );
  if (head !== undefined)
    expect(
      await linesOf(
        await send(`-/changes?after=${String(head)}`),
        changeEventSchema,
      ),
    ).toStrictEqual([]);
};

// Filters compare by each value's own JSON type: equality by JSON value, and
// ordering only within one JSON type: numbers by value, strings by code point,
// false before true. A value of another type, or a structured one, is never
// ordered against the operand.
const comparison: Case = async (scope) => {
  const { send } = scope;
  const values = {
    null: null,
    true: true,
    two: 2,
    ten: 10,
    text: "10",
    last: "\uFFFF",
    astral: "\u{1F600}",
    object: { deep: 1 },
  } as const;
  for (const [name, value] of Object.entries(values))
    expect(
      (
        await send(`compared/${name}`, {
          method: "PUT",
          ...json({ type: "compared", body: { n: value } }),
        })
      ).status,
    ).toBe(200);
  const matching = async (op: string, value: unknown) => {
    const where = [
      { kind: "is-type", type: { type: "compared" }, match: "exact" },
      { kind: "compare", field: ["body", "n"], op, value },
    ];
    const items = await drain(scope, `-/enumerate?${query("where", where)}`);
    return items.map(({ id }) => id.id.slice("compared/".length)).toSorted();
  };
  for (const [op, value, expected] of [
    ["gt", 3, ["ten"]],
    ["lt", 3, ["two"]],
    ["le", true, ["true"]],
    ["lt", true, []],
    ["gt", "1", ["astral", "last", "text"]],
    ["eq", 10, ["ten"]],
    ["ne", 10, ["astral", "last", "null", "object", "text", "true", "two"]],
    ["in", [2, "10"], ["text", "two"]],
    ["eq", { deep: 1 }, ["object"]],
    ["lt", { deep: 2 }, []],
    ["gt", "\uFFFF", ["astral"]],
  ] as const)
    expect({ op, value, ids: await matching(op, value) }).toStrictEqual({
      op,
      value,
      ids: expected,
    });
};

const authority: Case = async (scope) => {
  const { send } = scope;
  const write = (resource: unknown) =>
    send("a", { method: "PUT", body: JSON.stringify(resource) });
  expect((await write({ type: "text/plain", body: "hi" })).status).toBe(200);
  const resolved = await read(scope, "a");
  expect(resolved.authority).toMatchObject({
    scope: "uri",
    id: "https://www.iana.org/assignments/media-types",
  });
  expect(resolved.authority?.rev).toBeTruthy();
  expect(
    (await write({ type: "text/plain", body: "hi" })).headers.has(
      "BDP-Transaction",
    ),
  ).toBe(false);
  const supplied = { id: "package", rev: "1" };
  const body = { scope: null };
  const original = await write({ type: "custom/x", authority: supplied, body });
  expect(original.status).toBe(200);
  // A local authority is served absolute, qualified by the scope's base.
  expect((await read(scope, "a")).authority).toStrictEqual({
    ...supplied,
    scope: scope.base,
  });
  const replay = await write({
    type: "custom/x",
    authority: { ...supplied, scope: null },
    body,
  });
  expect(replay.headers.get("ETag")).toBe(original.headers.get("ETag"));
  expect(replay.headers.has("BDP-Transaction")).toBe(false);
  expect(
    (
      await write({ type: "custom/x", authority: supplied, body: {} })
    ).headers.has("BDP-Transaction"),
  ).toBe(true);
  expect(
    (
      await write({
        type: "note",
        authority: { scope: "uri", id: "relative-name", rev: "1" },
        body,
      })
    ).status,
  ).toBe(400);
  // A bare Core type path resolves to Core, so no write may mint one; the same
  // path under the writer's own authority is a different type.
  for (const type of ["operation", "beadtype/relationship-type", "alias"]) {
    await expectProblem(await write({ type, body }), invalidParameter, type);
    await expectProblem(
      await send("-/create", { method: "POST", ...json({ type, body }) }),
      invalidParameter,
      `create ${type}`,
    );
  }
  await expectProblem(
    await send("a", {
      method: "PATCH",
      headers: { "Content-Type": PATCH_MEDIA_TYPE },
      body: JSON.stringify([
        { op: "remove", path: "/authority" },
        { op: "replace", path: "/type", value: "capabilities" },
      ]),
    }),
    invalidParameter,
    "a patch onto a Core type",
  );
  await expectProblem(
    await write({ type: "operation", authority: CORE_AUTHORITY, body }),
    invalidParameter,
    "a Core type under the Core authority",
  );
  // Core retired its channel type, so its path is an ordinary one.
  expect(
    (
      await send("retired-core-type", {
        method: "PUT",
        ...json({ type: "channel", authority: CORE_AUTHORITY, body }),
      })
    ).status,
  ).toBe(200);
  expect(
    (await write({ type: "operation", authority: supplied, body })).status,
  ).toBe(200);
  expect((await write({ type: "operation/custom", body })).status).toBe(200);
  if (!advertises(scope, "core.enumerate")) return;
  // An ad-hoc type is never a Core type, though its path extends one, and a
  // local authority in a filter names the same type its writer stored.
  const isA = async (type: unknown) =>
    (
      await drain(
        scope,
        `-/enumerate?${query("where", [{ kind: "is-type", type }])}`,
      )
    ).map(({ id }) => id.id);
  expect(await isA({ type: "operation" })).toStrictEqual([]);
  expect(await isA({ type: "operation/custom" })).toStrictEqual(["a"]);
  expect(
    (
      await send("authored", {
        method: "PUT",
        ...json({ type: "custom/x", authority: supplied, body }),
      })
    ).status,
  ).toBe(200);
  for (const qualifier of [
    { id: "package" },
    { scope: scope.base, id: "package" },
  ])
    expect(await isA({ type: "custom/x", authority: qualifier })).toStrictEqual(
      ["authored"],
    );
  // An is-type reference with an authority holds only of that authority's type.
  const typed = "authority/plain";
  expect(
    (
      await send(typed, {
        method: "PUT",
        body: JSON.stringify({ type: "text/plain", body: "hi" }),
      })
    ).status,
  ).toBe(200);
  const ofType = async (qualifier: unknown) =>
    (
      await drain(
        scope,
        `-/enumerate?${query("where", [{ kind: "is-type", type: { type: "text/plain", authority: qualifier } }])}`,
      )
    ).map(({ id }) => id.id);
  const iana = {
    scope: "uri",
    id: "https://www.iana.org/assignments/media-types",
  };
  expect(await ofType(iana)).toEqual([typed]);
  expect(await ofType({ ...iana, rev: "0.0.0" })).toEqual([]);
  expect(
    await ofType({ scope: "uri", id: "https://example.test/types" }),
  ).toEqual([]);
};

const lifecycle: Case = async (scope) => {
  const { send } = scope;
  const head = await feedHead(scope);
  const original = { type: "issue/task", body: { status: "open" } };
  const created = await send("-/create", {
    method: "POST",
    ...json({
      ...original,
      requestedId: { kind: "exact", value: "tasks/ticket:16" },
    }),
  });
  expect(created.status).toBe(201);
  const ref = await bodyOf(created, resourceRefSchema);
  const location = requireDefined(
    created.headers.get("location") ?? undefined,
    "Create Location missing",
  );
  const initialTag = tagOf(created);
  const noOp = await send(location, {
    method: "PUT",
    headers: { "content-type": "application/json", "if-match": initialTag },
    body: JSON.stringify(original),
  });
  expect(noOp.status).toBe(200);
  expect(noOp.headers.get("etag")).toBe(initialTag);
  expect(noOp.headers.get("BDP-Transaction")).toBeNull();
  const patched = await send(location, {
    method: "PATCH",
    headers: { "content-type": PATCH_MEDIA_TYPE, "if-match": initialTag },
    body: '[{"op":"replace","path":"/body/status","value":"done"}]',
  });
  expect(patched.status).toBe(200);
  expect(patched.headers.get("etag")).not.toBe(initialTag);
  expect((await send(location, { method: "DELETE" })).status).toBe(200);
  expect((await send(location)).status).toBe(410);
  const revision = encodeURIComponent(String(ref.rev));
  const pinned = await bodyOf(
    await send(`${location}?revision=${revision}`),
    resourceSchema,
  );
  expect(pinned.body).toStrictEqual(original.body);
  const history = await bodyOf(
    await send(`${location}/-/revisions`),
    pageSchema,
  );
  expect(history.items).toHaveLength(3);
  expect(history.items.at(-1)).toMatchObject({ retired: true, body: null });
  const resumed = await linesOf(
    await send(`-/changes?after=${String(head)}`),
    changeEventSchema,
  );
  expect(resumed.map((event) => event.kind)).toStrictEqual([
    "created",
    "updated",
    "deleted",
  ]);
};

export const writeCases: Readonly<Record<string, Case>> = {
  "wire.fence": fence,
  "wire.create": create,
  "wire.create-input": createInput,
  "wire.put": put,
  "wire.patch": patch,
  "wire.delete": deletion,
  "wire.numbers": numbers,
  "wire.comparison": comparison,
  "wire.authority": authority,
  "wire.lifecycle": lifecycle,
  ...limitCases,
};
