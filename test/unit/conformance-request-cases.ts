import { expect } from "vitest";
import { z } from "zod";

import { PROTOCOL_VERSION, resourceSchema } from "../../src/contracts.ts";
import { importReportSchema } from "../../src/contracts/transfer.ts";
import {
  type Case,
  core,
  createNote,
  getJson,
  isNote,
  postJson,
  show,
  successOf,
} from "./conformance-client.ts";
import type { ConformanceScope } from "./conformance-harnesses.ts";
import {
  bodyOf,
  callPath,
  expectProblem,
  JSON_TYPE,
  JSONL_TYPE,
  jsonOf,
  PAGE_TYPE,
} from "./http-fixture.ts";

// Cases about how a request is read, before and beside what it asks for.

const rows = z.array(resourceSchema);
const NO_STORE = /\bno-store\b/u;
const INVALID = { status: 400, code: "invalid-parameter" } as const;

const versions: Case = async (scope) => {
  const asking = (path: string, version: string) =>
    scope.send(path, { headers: { "bdp-version": version } });
  for (const path of ["", scope.sample.id, "absent/resource"]) {
    expect(
      (await scope.send(path)).headers.get("bdp-version"),
      `At ${path}`,
    ).toBe(PROTOCOL_VERSION);
    const named = await asking(path, PROTOCOL_VERSION);
    expect(named.headers.get("bdp-version"), `At ${path}`).toBe(
      PROTOCOL_VERSION,
    );
    await expectProblem(
      await asking(path, "9.9.9"),
      { status: 406, code: "unsupported-version" },
      path,
    );
    for (const malformed of ["", "latest", ">=0.2.0", "0.2.3, 0.2.3"])
      await expectProblem(await asking(path, malformed), INVALID, malformed);
  }
  const { next = "" } = await bodyOf(
    await scope.send("-/types?bdp-page-size=1", {
      headers: { accept: PAGE_TYPE },
    }),
    z.looseObject({ next: z.string().optional() }),
  );
  await expectProblem(await asking(next, "9.9.9"), INVALID, "continuation");
};

const requestMetadata: Case = async (scope) => {
  const sending = (metadata: string) =>
    scope.send(scope.sample.id, {
      headers: { accept: JSON_TYPE, "bdp-request-metadata": metadata },
    });
  expect((await sending('{"example.org/trace":{"n":1}}')).status).toBe(200);
  for (const malformed of [
    "",
    "[]",
    "null",
    "{",
    '{"a":1}, {"b":2}',
    '{"a":1,"a":1}',
    '{"a":{"b":1,"\\u0062":2}}',
    '{"outputMode":"json"}',
    '{"OUTPUTMODE":"json"}',
    '{"a":"\u00e9"}',
  ])
    await expectProblem(await sending(malformed), INVALID, malformed);
};

const targetPaths: Case = async (scope) => {
  for (const [path, status] of [
    ["a%2Fb", 400],
    ["a//b", 400],
    ["a/%2D/b", 400],
    ["%2D", 400],
    ["a@b", 400],
    ["a%40b", 400],
    ["a%", 400],
    ["%FF", 400],
    // Decoded once, this names a segment spelled with a percent sign.
    ["a/%252D", 404],
    ["bdp/anything", 404],
    ["a+b", 404],
  ] as const)
    await expectProblem(
      await scope.send(path),
      {
        status,
        code: status === 404 ? "resource-not-found" : "invalid-parameter",
      },
      path,
    );
};

// Walks a list by independent reads, each past the last ID the one before it
// returned, even once that resource is gone.
async function listWindows(scope: ConformanceScope): Promise<void> {
  for (const name of ["walk/1", "walk/2", "walk/3", "walk/4"])
    await createNote(scope, name);
  const past = (value: string): Readonly<Record<string, unknown>> => ({
    where: [
      { kind: "compare", field: ["id", "id"], op: "gt", value },
      {
        kind: "compare",
        field: ["id", "id"],
        op: "lt",
        value: `${scope.idOf("walk")}~`,
      },
    ],
    sort: [{ field: ["id", "id"], direction: "asc" }],
    limit: 2,
  });
  const windowSchema = z.strictObject({
    kind: z.literal("success"),
    value: rows,
  });
  const read = async (after: string): Promise<ReadonlyArray<string>> => {
    const args = past(after);
    const query = new URLSearchParams({
      "bdp-args": JSON.stringify(args),
      "bdp-format": "json",
    });
    const got = await bodyOf(
      await scope.send(`${callPath("list")}?${query.toString()}`),
      windowSchema,
    );
    expect((await core(scope, "list", args)).outcome).toStrictEqual(got);
    return got.value.map(({ id }) => id.id);
  };
  const ids = ["walk/1", "walk/2", "walk/3", "walk/4"].map(scope.idOf);
  const first = await read(`${scope.idOf("walk")}/0`);
  expect(first).toStrictEqual(ids.slice(0, 2));
  const last = first.at(-1) ?? "";
  successOf(await core(scope, "delete", { target: { id: last } }));
  expect(await read(last)).toStrictEqual(ids.slice(2));
}

const getCall: Case = async (scope) => {
  for (const name of ["got/a", "got/b"]) await createNote(scope, name);
  const list = callPath("list");
  const reply = await getJson(scope, `${list}?limit=2`);
  expect(reply.status).toBe(200);
  for (const header of ["bdp-call-id", "bdp-cause"])
    expect(reply.headers.get(header), `The ${header}`).toMatch(/^"[!-~]+"$/u);
  const outcome = await bodyOf(
    reply,
    z.strictObject({ kind: z.literal("success"), value: rows }),
  );
  expect(outcome.value).toHaveLength(2);
  const etag = reply.headers.get("etag") ?? "";
  const unchanged = await scope.send(`${list}?limit=2`, {
    headers: { accept: JSON_TYPE, "if-none-match": etag },
  });
  expect({
    status: unchanged.status,
    callId: unchanged.headers.get("bdp-call-id"),
  }).toStrictEqual({ status: 304, callId: null });
  // The format is in the URL, and a page's successors need no Call.
  const page = await scope.send(
    `${list}?limit=2&bdp-format=page&bdp-page-size=1`,
  );
  expect(page.headers.get("content-type")).toBe(PAGE_TYPE);
  for (const query of [
    "?limit=x",
    "?limit=1&limit=1",
    "?where=x",
    "?unknown=1",
    "?bdp-other=1",
    "?limit=%221%22",
  ])
    await expectProblem(
      await getJson(scope, `${list}${query}`),
      INVALID,
      query,
    );
  await listWindows(scope);
  for (const [member, method, allow] of [
    ["create", "GET", "OPTIONS, POST"],
    ["list", "HEAD", "OPTIONS, GET, POST"],
    ["list", "DELETE", "OPTIONS, GET, POST"],
  ] as const) {
    const refused = await scope.send(callPath(member), { method });
    expect({
      status: refused.status,
      allow: refused.headers.get("allow"),
    }).toStrictEqual({ status: 405, allow });
  }
  await expectProblem(
    await postJson(scope, `${list}?limit=1`, { arguments: {} }),
    INVALID,
  );
  await expectProblem(
    await postJson(
      scope,
      list,
      { arguments: { where: [isNote(scope)] }, outputFormat: "jsonl" },
      JSON_TYPE,
    ),
    INVALID,
  );
};

const listValues: Case = async (scope) => {
  const values = {
    text: "1",
    number: 1,
    yes: true,
    word: "true",
    nothing: null,
    plus: "a+b",
  };
  for (const [name, held] of Object.entries(values))
    await createNote(scope, `held/${name}`, { held });
  await createNote(scope, "held/list", { held: [1] });
  await createNote(scope, "held/absent", {});
  const matching = async (value: string) =>
    (await bodyOf(await getJson(scope, `-/list?body.held=${value}`), rows)).map(
      ({ id }) => id.id,
    );
  for (const [value, names] of [
    ["1", ["number"]],
    ["1.0", ["number"]],
    ["10e-1", ["number"]],
    ["%221%22", ["text"]],
    ["true", ["yes"]],
    ["%22true%22", ["word"]],
    ["null", ["nothing"]],
    ["a+b", ["plus"]],
    ["a%20b", []],
    ["1.00000000000000000000001", []],
  ] as const)
    expect({ value, ids: await matching(value) }).toStrictEqual({
      value,
      ids: names.map((name) => scope.idOf(`held/${name}`)),
    });
  for (const value of ["%5B1%5D", "%7B%7D", "%22open", "1x", "-"])
    await expectProblem(
      await getJson(scope, `-/list?body.held=${value}`),
      INVALID,
      value,
    );
};

const caching: Case = async (scope) => {
  const shown = await getJson(scope, scope.sample.id);
  expect(shown.headers.get("cache-control")).toMatch(/\bno-cache\b/u);
  for (const path of ["absent/resource", "-/export"])
    expect(
      (await scope.send(path)).headers.get("cache-control"),
      `At ${path}`,
    ).toMatch(NO_STORE);
  await expectProblem(
    await scope.send("-/export", { headers: { "if-none-match": '"x"' } }),
    INVALID,
  );
};

const progressSchema = z.strictObject({
  receivedThrough: z.int().nonnegative(),
  next: z.string(),
});

const sendLines = (
  scope: ConformanceScope,
  input: Readonly<{
    path: string;
    lines: ReadonlyArray<string>;
    key?: string;
  }>,
): Promise<Response> =>
  scope.send(input.path, {
    method: "POST",
    headers: {
      "content-type": JSONL_TYPE,
      accept: JSON_TYPE,
      ...(input.key === undefined ? {} : { "bdp-import-key": input.key }),
    },
    body: input.lines.map((line) => `${line}\n`).join(""),
  });

const importSegments: Case = async (scope) => {
  await createNote(scope, "carried");
  const lines = (await (await scope.send("-/export")).text())
    .trimEnd()
    .split("\n")
    .map((line) =>
      line.includes('"title":"Sample"') ?
        line
          .replace('"title":"Sample"', '"title":"Moved"')
          .replace(/,"rev":"[^"]*"/u, "")
      : line,
    );
  const first = {
    path: "-/import?segmented=true&conflict=replace",
    lines: lines.slice(0, 2),
    key: "transfer-1",
  };
  const begun = await sendLines(scope, first);
  expect(begun.status).toBe(202);
  expect(begun.headers.get("cache-control")).toMatch(NO_STORE);
  const progress = await bodyOf(begun, progressSchema);
  expect(progress.receivedThrough).toBe(1);
  // The same first segment is answered again, and a different one refused.
  expect(
    await bodyOf(await sendLines(scope, first), progressSchema),
  ).toStrictEqual(progress);
  await expectProblem(
    await sendLines(scope, { ...first, lines: lines.slice(0, 1) }),
    INVALID,
  );
  const last = { path: progress.next, lines: lines.slice(2) };
  await expectProblem(await scope.send(progress.next), {
    status: 405,
    code: "method-not-allowed",
  });
  // Nothing is visible until the file is whole.
  expect((await show(scope, scope.sample.id)).body).toMatchObject({
    title: "Sample",
  });
  const settled = await sendLines(scope, last);
  expect(settled.status).toBe(200);
  const report = await bodyOf(settled, importReportSchema);
  // What a replacement overwrites is still reported.
  expect(report).toMatchObject({
    updated: 1,
    skipped: 0,
    conflicts: [{ id: { id: scope.sample.id } }],
  });
  expect((await show(scope, scope.sample.id)).body).toMatchObject({
    title: "Moved",
  });
  expect(
    await bodyOf(await sendLines(scope, last), importReportSchema),
  ).toStrictEqual(report);
  for (const { path, key } of [
    { path: first.path, key: undefined },
    { path: "-/import", key: "transfer-2" },
    { path: progress.next, key: "transfer-2" },
  ])
    await expectProblem(
      await sendLines(scope, {
        path,
        lines,
        ...(key === undefined ? {} : { key }),
      }),
      INVALID,
      path,
    );
  await expectProblem(
    await sendLines(scope, { path: "-/imports/none", lines }),
    {
      status: 404,
      code: "resource-not-found",
    },
  );
};

// The scope's own URL, exactly as its handler serves it, names this scope.
const EXPORTED = z.looseObject({ kind: z.string().optional() });

// The current data without its packages, sent back where it came from.
const dataOnly: Case = async (scope) => {
  await createNote(scope, "carried");
  const file = async (query: string) => {
    const reply = await scope.send(`-/export?${query}`);
    expect(reply.status).toBe(200);
    return (await reply.text()).trimEnd().split("\n");
  };
  const lines = await file("dataOnly=true");
  const [opening, ...rest] = lines.map((line) =>
    EXPORTED.parse(jsonOf(line, z.unknown())),
  );
  const closing = rest.pop();
  expect(opening).toMatchObject({
    kind: "data-export-begin",
    scope: scope.base,
  });
  expect(opening).not.toHaveProperty("history");
  expect(closing).toStrictEqual({ kind: "export-end", count: rest.length });
  const { authority } = scope.note;
  expect(
    z
      .array(z.looseObject({ authority: z.string() }))
      .parse(opening?.["requirements"])
      .some((item) => item.authority === authority),
  ).toBe(authority !== undefined);
  expect((await file("dataOnly=false&history=false"))[0]).toContain(
    '"kind":"export-begin"',
  );
  await expectProblem(
    await scope.send("-/export?dataOnly=true&history=true"),
    INVALID,
  );
  const send = (body: ReadonlyArray<string>, query = "") =>
    sendLines(scope, { path: `-/import?${query}`, lines: body });
  for (const query of ["dryRun=true", "conflict=replace"])
    expect(
      await bodyOf(await send(lines, query), importReportSchema),
    ).toMatchObject({ imported: rest.length, unchanged: rest.length });
  const reopened = (change: object): ReadonlyArray<string> => [
    JSON.stringify({ ...opening, ...change }),
    ...lines.slice(1),
  ];
  const requirement = {
    authority: "urn:example:absent",
    definitionAuthority: "urn:example:absent",
    version: "1.0.0",
    documentSha256: "0".repeat(64),
    imports: {},
  };
  for (const [name, change] of [
    ["both modes", { history: true }],
    ["no requirements", { requirements: undefined }],
    ["requirements on a whole backup", { kind: "export-begin" }],
    ["an unknown mode", { kind: "some-export-begin" }],
    ["a repeated requirement", { requirements: [requirement, requirement] }],
  ] as const)
    await expectProblem(await send(reopened(change)), INVALID, name);
  const unsafe = { status: 409, code: "referential-integrity" } as const;
  for (const query of ["", "conflict=skip", "conflict=replace&dryRun=true"])
    await expectProblem(
      await send(reopened({ requirements: [requirement] }), query),
      unsafe,
      query,
    );
};

const localScope: Case = async (scope) => {
  const { id } = scope.sample;
  const home = scope.base;
  const whole = await show(scope, id);
  expect(
    successOf(await core(scope, "show", { target: { scope: home, id } })),
  ).toMatchObject({ id: { id }, body: whole.body });
  for (const other of [home.slice(0, -1), "https://other.example/"])
    await expectProblem(
      await postJson(scope, callPath("show"), {
        arguments: { target: { scope: other, id } },
      }),
      INVALID,
      other,
    );
};

export const requestCases: Readonly<Record<string, Case>> = {
  "suite.version": versions,
  "suite.request-metadata": requestMetadata,
  "suite.target-paths": targetPaths,
  "suite.get-call": getCall,
  "suite.list-values": listValues,
  "suite.local-scope": localScope,
  "suite.caching": caching,
  "suite.import-segments": importSegments,
  "suite.data-only": dataOnly,
};
