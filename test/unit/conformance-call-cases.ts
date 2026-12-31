import { expect } from "vitest";
import { z } from "zod";

import { resourceSchema } from "../../src/contracts.ts";
import { operationBodySchema } from "../../src/contracts/model.ts";
import { importReportSchema } from "../../src/contracts/transfer.ts";
import {
  type Case,
  core,
  createNote,
  getJson,
  isNote,
  postJson,
  show,
  stdlib,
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
} from "./http-fixture.ts";

// Cases about what a Call accepts, refuses and leaves alone.

const STDLIB_CALL = "sys/packages/stdlib";
const FOREIGN = "https://elsewhere.example.test/scope/";
const UNMATCHED = {
  kind: "compare",
  field: ["body", "title"],
  op: "eq",
  value: "Never",
} as const;

const idsOf = (value: unknown): ReadonlyArray<string> =>
  z
    .array(resourceSchema)
    .parse(value)
    .map(({ id }) => id.id);

const callArguments: Case = async (scope) => {
  for (const [body, code] of [
    [{}, "malformed-request"],
    [{ arguments: [] }, "malformed-request"],
    [{ arguments: {}, idempotencyKey: null }, "malformed-request"],
    [{ arguments: {}, calledBy: null }, "malformed-request"],
    [{ arguments: {}, causedBy: 7 }, "malformed-request"],
    [
      { arguments: {}, provenance: { committedAt: "2026-01-01T00:00:00Z" } },
      "malformed-request",
    ],
    [
      { arguments: {}, provenance: { inception: { source: "x" } } },
      "malformed-request",
    ],
    [
      {
        arguments: {},
        provenance: {
          principals: [{ id: "urn:people:ada", basis: "authenticated" }],
        },
      },
      "malformed-request",
    ],
    [{ arguments: {}, calledBy: "parent" }, "invalid-parameter"],
    [
      { arguments: {}, calledBy: "parent", causedBy: "other" },
      "invalid-parameter",
    ],
    [{ arguments: { scope: FOREIGN } }, "invalid-parameter"],
    [{ arguments: { scope: null } }, "invalid-parameter"],
    [{ arguments: { where: null } }, "invalid-parameter"],
  ] as const)
    await expectProblem(
      await postJson(scope, callPath("list"), body),
      { status: 400, code },
      JSON.stringify(body),
    );
  await expectProblem(
    await postJson(scope, `${STDLIB_CALL}/query/-/call`, {
      arguments: { scope: FOREIGN },
    }),
    { status: 400, code: "invalid-parameter" },
  );
};

const listBounds: Case = async (scope) => {
  for (const name of ["b", "c", "a"])
    await createNote(scope, `bounded/${name}`, { title: name, rank: 1 });
  const where = [
    isNote(scope),
    { kind: "compare", field: ["body", "rank"], op: "eq", value: 1 },
  ];
  const sort = [{ field: ["body", "title"], direction: "desc" }];
  const listed = async (args: Readonly<Record<string, unknown>>) =>
    idsOf(successOf(await core(scope, "list", { where, ...args })));
  // The keys order every match before the limit cuts any.
  expect(await listed({ sort, limit: 1 })).toStrictEqual([
    scope.idOf("bounded/c"),
  ]);
  expect(await listed({ limit: 0 })).toHaveLength(3);
  expect(await listed({ where: [UNMATCHED] })).toStrictEqual([]);
  const { limits } = await operationAt(scope, "core/list");
  // It holds every match, so it publishes no maximum and refuses no count.
  expect(limits).toStrictEqual({});
  expect(await listed({ limit: Number.MAX_SAFE_INTEGER })).toHaveLength(3);
  for (const limit of [-1, 0.5])
    await expectProblem(
      await postJson(scope, callPath("list"), { arguments: { limit } }),
      { status: 400, code: "invalid-parameter" },
      String(limit),
    );
};

const operationAt = async (
  scope: Parameters<Case>[0],
  name: string,
): Promise<z.output<typeof operationBodySchema>> =>
  operationBodySchema.parse((await show(scope, `sys/packages/${name}`)).body);

const operationDescriptors: Case = async (scope) => {
  const listed = await bodyOf(
    await getJson(scope, "-/operations"),
    z.array(resourceSchema),
  );
  for (const descriptor of listed) {
    expect(await show(scope, descriptor.id.id)).toStrictEqual(descriptor);
    const { limits, limitsFor } = operationBodySchema.parse(descriptor.body);
    expect({
      id: descriptor.id.id,
      paired: (limits === undefined) === (limitsFor === undefined),
    }).toStrictEqual({ id: descriptor.id.id, paired: true });
  }
};

const queryBounds: Case = async (scope) => {
  for (const name of ["x", "y"])
    await createNote(scope, `asked/${name}`, { title: name, asked: true });
  const asked = {
    kind: "cond",
    condition: { kind: "has", field: ["body", "asked"] },
  };
  const titled = (value: string) => ({
    kind: "cond",
    condition: { kind: "compare", field: ["body", "title"], op: "eq", value },
  });
  const before = await (await scope.send("-/export")).text();
  const matched = async (where: unknown, limit?: number) =>
    idsOf(
      successOf(
        await stdlib(scope, "query", {
          where,
          ...(limit === undefined ? {} : { limit }),
        }),
      ),
    );
  expect(
    await matched({ kind: "any", of: [titled("x"), titled("y")] }),
  ).toHaveLength(2);
  expect(
    await matched({
      kind: "all",
      of: [asked, { kind: "not", expr: titled("x") }],
    }),
  ).toStrictEqual([scope.idOf("asked/y")]);
  expect(await matched(asked, 1)).toStrictEqual([scope.idOf("asked/x")]);
  // The same records again: a query leaves nothing behind.
  expect(recordsOf(await (await scope.send("-/export")).text())).toStrictEqual(
    recordsOf(before),
  );
  for (const [member, args, stdlibReason] of [
    ["query", { limit: 0 }, undefined],
    [
      "query",
      { where: { kind: "via", edge: "no/such/path" } },
      "query-capability-unsupported",
    ],
    ["search", { text: "x", mode: "semantic" }, "search-mode-unsupported"],
    ["search", { text: "x", mode: "hybrid" }, "search-mode-unsupported"],
    [
      "graph",
      { roots: [{ id: scope.sample.id }], depth: 1000 },
      "graph-depth-exceeded",
    ],
  ] as const)
    await expectProblem(
      await postJson(scope, `${STDLIB_CALL}/${member}/-/call`, {
        arguments: args,
      }),
      {
        status: 400,
        code: "invalid-parameter",
        ...(stdlibReason === undefined ? {} : { stdlibReason }),
      },
      JSON.stringify(args),
    );
};

const recordsOf = (file: string): ReadonlyArray<unknown> =>
  file
    .trimEnd()
    .split("\n")
    .slice(1, -1)
    .map((line) => jsonOf(line, z.unknown()));

const searchHits: Case = async (scope) => {
  await createNote(scope, "found/twice", { title: "zebra zebra" });
  await createNote(scope, "found/once", { title: "zebra crossing the road" });
  const search = async (args: Readonly<Record<string, unknown>>) =>
    z
      .array(
        z.strictObject({
          resource: z.looseObject({ id: z.string() }),
          score: z.number(),
          snippet: z.string().optional(),
        }),
      )
      .parse(successOf(await stdlib(scope, "search", args)));
  const hits = await search({ text: "zebra" });
  expect(new Set(hits.map(({ resource }) => resource.id))).toStrictEqual(
    new Set(["found/twice", "found/once"].map(scope.idOf)),
  );
  const scores = hits.map(({ score }) => score);
  expect(scores).toStrictEqual(scores.toSorted((left, right) => right - left));
  expect(await search({ text: "zebra", limit: 1 })).toStrictEqual(
    hits.slice(0, 1),
  );
};

const writeRefusals: Case = async (scope) => {
  const versioned =
    scope.profile.capabilities.scope["revisionModel"] === "versioned";
  for (const [name, guards] of [
    ["update", ["ifAbsent", "ifRevision", "precondition"]],
    ["delete", ["ifRevision", "precondition"]],
  ] as const) {
    const { limits = {} } = await operationAt(scope, `core/${name}`);
    expect({ name, limits }).toMatchObject({
      name,
      limits: Object.fromEntries(
        guards.map((guard) => [guard, guard !== "ifRevision" || versioned]),
      ),
    });
  }
  const target = { id: scope.sample.id };
  const unmet = { target, precondition: [UNMATCHED] };
  for (const [member, args] of [
    ["update", { ...unmet, body: { kind: "merge", value: { title: "X" } } }],
    ["delete", unmet],
    ["delete", { ...unmet, dryRun: true }],
  ] as const) {
    const reply = await postJson(scope, callPath(member), { arguments: args });
    expect({ member, status: reply.status }).toStrictEqual({
      member,
      status: 412,
    });
    expect(await reply.json()).toMatchObject({
      outcome: { kind: "fault", problem: { code: "precondition-failed" } },
    });
  }
  for (const args of [
    { target: { ...target, scope: FOREIGN } },
    { target: { ...target, rev: "r" } },
  ])
    await expectProblem(
      await postJson(scope, callPath("delete"), { arguments: args }),
      { status: 400, code: "invalid-parameter" },
      JSON.stringify(args),
    );
  await expectProblem(
    await postJson(scope, callPath("update"), {
      arguments: { target, ifAbsent: true },
    }),
    { status: 400, code: "invalid-parameter" },
  );
  expect((await show(scope, scope.sample.id)).body).toMatchObject({
    title: "Sample",
  });
};

const SPECIALIZED = [
  "types",
  "operations",
  "revisions",
  "changes",
  "export",
  "import",
  "invoke",
] as const;

const callBound = async (scope: ConformanceScope) => {
  const replies: Readonly<{ call: string; reply: Response }>[] = [];
  for (const member of SPECIALIZED)
    if (scope.profile.operations.includes(`core/${member}`))
      for (const method of ["POST", "GET"])
        replies.push({
          call: `${method} ${member}`,
          reply: await scope.send(callPath(member), {
            method,
            ...(method === "POST" ?
              { headers: { "content-type": JSON_TYPE }, body: "{" }
            : {}),
          }),
        });
  return replies;
};

// Only an address with a Call can refuse a method, and then says what it takes.
const callMethods: Case = async (scope) => {
  for (const name of scope.profile.operations) {
    const reply = await scope.send(`sys/packages/${name}/-/call`, {
      method: "PUT",
    });
    const allow = reply.headers.get("allow");
    if (SPECIALIZED.some((member) => name === `core/${member}`)) {
      expect({ name, status: reply.status, allow }).toStrictEqual({
        name,
        status: 404,
        allow: null,
      });
      continue;
    }
    expect({ name, status: reply.status }).toStrictEqual({ name, status: 405 });
    expect(`${name}: ${allow ?? ""}`).toMatch(/: OPTIONS, (?:GET, )?POST$/u);
  }
};

const boundOperations: Case = async (scope) => {
  for (const { call, reply } of await callBound(scope))
    await expectProblem(
      reply,
      { status: 404, code: "resource-not-found" },
      call,
    );
  // A readable resource that is no operation has no Call either.
  await expectProblem(await scope.send(`${scope.sample.id}/-/call`), {
    status: 404,
    code: "resource-not-found",
  });
};

// Invoke describes the Call of every operation, so its own forwards nothing:
// neither the inner request's effect nor a claim on its key.
const invokeItself: Case = async (scope) => {
  const id = scope.idOf("forwarded");
  const note = { ...scope.note, body: { once: true } };
  const request = {
    arguments: { ...note, requestedId: { kind: "exact", value: id } },
    ...(scope.profile.capabilities.scope["revisionModel"] === "versioned" ?
      { idempotencyKey: "forwarded-key" }
    : {}),
  };
  const target = { id: callPath("create").replace(/\/-\/call$/u, "") };
  for (const body of [
    { arguments: { target, request } },
    { target, request },
    request,
  ])
    await expectProblem(
      await postJson(scope, callPath("invoke"), body),
      { status: 404, code: "resource-not-found" },
      JSON.stringify(body),
    );
  await expectProblem(await getJson(scope, id), {
    status: 404,
    code: "resource-not-found",
  });
  const direct = await postJson(scope, callPath("create"), {
    ...request,
    arguments: {
      ...note,
      requestedId: { kind: "exact", value: scope.idOf("direct") },
    },
  });
  expect(direct.status).toBe(200);
};

const roundTrip: Case = async (scope) => {
  const body = {
    largest: Number.MAX_SAFE_INTEGER,
    smallest: -1.5e-7,
    text: '\u{1F9EC} \u0000 \uE000 "\\',
    nested: [{ deep: [null, true, { "": 0 }] }, []],
  };
  const reply = await postJson(scope, callPath("create"), {
    arguments: { ...scope.note, body },
  });
  expect(reply.status).toBe(200);
  expect(reply.headers.get("location")).toBeNull();
  const { outcome } = z
    .looseObject({ outcome: z.looseObject({ value: resourceSchema }) })
    .parse(await reply.json());
  const { id } = outcome.value.id;
  expect(id).not.toBe("");
  expect((await show(scope, id)).body).toStrictEqual(body);
};

const importRefusals: Case = async (scope) => {
  const lines = (await (await scope.send("-/export")).text())
    .trimEnd()
    .split("\n");
  const [opening = "", ...rest] = lines;
  const closing = rest.at(-1) ?? "";
  const send = (file: ReadonlyArray<string>, type = JSONL_TYPE) =>
    scope.send("-/import", {
      method: "POST",
      headers: { "content-type": type },
      body: file.map((line) => `${line}\n`).join(""),
    });
  for (const [name, file] of [
    ["a second opening", [opening, opening, ...rest]],
    ["a second closing", [...lines, closing]],
    ["a record after the closing", [...lines, rest[0] ?? ""]],
    ["no closing", lines.slice(0, -1)],
  ] as const)
    await expectProblem(
      await send(file),
      { status: 400, code: "malformed-request" },
      name,
    );
  await expectProblem(await send(lines, "application/json"), {
    status: 415,
    code: "unsupported-media-type",
  });
};

// A sender's notes on the framing, one of them a count that would mislead.
const importAnnotations: Case = async (scope) => {
  const histories =
    scope.profile.capabilities.intrinsics["import"]?.["history"] === true ?
      ["false", "true"]
    : ["false"];
  for (const history of histories) {
    const read = async (): Promise<ReadonlyArray<string>> =>
      (await (await scope.send(`-/export?history=${history}`)).text())
        .trimEnd()
        .split("\n");
    const lines = await read();
    const annotated = (metadata: {
      opening?: unknown;
      closing?: unknown;
    }): string =>
      lines
        .map((line, index) => {
          const value =
            index === 0 ? metadata.opening
            : index === lines.length - 1 ? metadata.closing
            : undefined;
          return value === undefined ? line : (
              `${line.slice(0, -1)},"metadata":${JSON.stringify(value)}}`
            );
        })
        .map((line) => `${line}\n`)
        .join("");
    const send = (body: string, query: string) =>
      scope.send(`-/import?${query}`, {
        method: "POST",
        headers: { "content-type": JSONL_TYPE, accept: JSON_TYPE },
        body,
      });
    const opening = {
      "example.org": { transferId: "t7", count: 0, nested: [null, {}] },
    };
    const closing = { "example.org": null, count: 0 };
    const replay = "conflict=replace";
    const plain = await bodyOf(
      await send(annotated({}), replay),
      importReportSchema,
    );
    for (const metadata of [
      { opening },
      { closing },
      { opening, closing },
      { opening: {}, closing: {} },
    ])
      expect(
        await bodyOf(
          await send(annotated(metadata), replay),
          importReportSchema,
        ),
      ).toStrictEqual(plain);
    expect((await read()).slice(1)).toStrictEqual(lines.slice(1));
    for (const malformed of [null, true, 1, "note", []])
      for (const metadata of [{ opening: malformed }, { closing: malformed }])
        await expectProblem(
          await send(annotated(metadata), replay),
          { status: 400, code: "malformed-request" },
          JSON.stringify(metadata),
        );
  }
};

export const callCases: Readonly<Record<string, Case>> = {
  "suite.call-arguments": callArguments,
  "suite.list-bounds": listBounds,
  "suite.operation-descriptors": operationDescriptors,
  "suite.query-bounds": queryBounds,
  "suite.search-hits": searchHits,
  "suite.write-refusals": writeRefusals,
  "suite.bound-operations": boundOperations,
  "suite.call-methods": callMethods,
  "suite.invoke-itself": invokeItself,
  "suite.round-trip": roundTrip,
  "suite.import-annotations": importAnnotations,
  "suite.import-refusals": importRefusals,
};
