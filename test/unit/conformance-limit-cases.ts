import { expect } from "vitest";

import { LIMITS, resourceRefSchema } from "../../src/contracts.ts";
import {
  advertises,
  bodyOf,
  type Case,
  drain,
  expectProblem,
  invalidParameter,
  json,
  query,
  read,
} from "./conformance-wire.ts";

const tooLarge = { status: 413, code: "request-too-large" } as const;
const validationFailed = { status: 400, code: "validation-failed" } as const;
const JSON_CONTENT = { "content-type": "application/json" } as const;
// U+20AC is three UTF-8 bytes and one UTF-16 code unit: the widest a stored key
// grows per counted unit without a surrogate pair.
const WIDE = "€";
// Deep enough to overflow the stack of a recursive walk, in a 10 KB body.
const HOSTILE_DEPTH = 5000;

// A refused write leaves the resource as it was and commits nothing.
async function expectRefusedWrite(
  input: Readonly<{
    scope: Parameters<Case>[0];
    path: string;
    init: RequestInit;
    expected: Readonly<{ status: number; code: string }>;
    context: string;
  }>,
): Promise<void> {
  const { scope, path, init, expected, context } = input;
  const before = await read(scope, path);
  const refused = await scope.send(path, init);
  expect({
    context,
    transaction: refused.headers.has("BDP-Transaction"),
  }).toStrictEqual({ context, transaction: false });
  await expectProblem(refused, expected, context);
  expect(await read(scope, path)).toStrictEqual(before);
}

const requestSize: Case = async (scope) => {
  const { send } = scope;
  const envelope = (fill: number) =>
    `{"type":"note","body":"${"x".repeat(fill)}"}`;
  const fill = LIMITS.requestBodyBytes - envelope(0).length;
  const put = (
    body: string,
    headers: Readonly<Record<string, string>> = JSON_CONTENT,
  ) => ({
    method: "PUT",
    headers,
    body,
  });
  const atLimit = await send("sized", put(envelope(fill)));
  expect(atLimit.status).toBe(200);
  expect((await read(scope, "sized")).body).toHaveLength(fill);
  await expectRefusedWrite({
    scope,
    path: "sized",
    init: put(envelope(fill + 1)),
    expected: tooLarge,
    context: "a body one byte over the limit",
  });
  // D.5: a Scope accepts at least 4096 bytes of request context.
  const metadata = (bytes: number) => ({
    ...JSON_CONTENT,
    "BDP-Metadata": `{"pad":"${"x".repeat(bytes - '{"pad":""}'.length)}"}`,
  });
  expect(
    (await send("sized", put('{"type":"note","body":1}', metadata(4096))))
      .status,
  ).toBe(200);
  await expectRefusedWrite({
    scope,
    path: "sized",
    init: put(
      '{"type":"note","body":2}',
      metadata(LIMITS.requestContextBytes + 1),
    ),
    expected: tooLarge,
    context: "request context over the limit",
  });
};

// A JSON document nesting `depth` containers: the write envelope, then arrays.
const nestedWrite = (depth: number): string =>
  `{"type":"note","body":${"[".repeat(depth - 1)}${"]".repeat(depth - 1)}}`;

const jsonDepth: Case = async (scope) => {
  const { send } = scope;
  const deepest = await send("deep", {
    method: "PUT",
    headers: JSON_CONTENT,
    body: nestedWrite(LIMITS.jsonDepth),
  });
  expect(deepest.status).toBe(200);
  expect(JSON.stringify((await read(scope, "deep")).body)).toBe(
    "[".repeat(LIMITS.jsonDepth - 1) + "]".repeat(LIMITS.jsonDepth - 1),
  );
  // One level too deep, and deep enough to exhaust a recursive validator.
  for (const depth of [LIMITS.jsonDepth + 1, HOSTILE_DEPTH])
    await expectRefusedWrite({
      scope,
      path: "deep",
      init: { method: "PUT", headers: JSON_CONTENT, body: nestedWrite(depth) },
      expected: validationFailed,
      context: `a write ${String(depth)} levels deep`,
    });
  if (advertises(scope, "core.patch")) {
    // Each request is within the limit; the resource it would make is not.
    const innermost = `/body${"/0".repeat(LIMITS.jsonDepth - 2)}`;
    await expectRefusedWrite({
      scope,
      path: "deep",
      init: {
        method: "PATCH",
        headers: { "content-type": "application/json-patch+json" },
        body: JSON.stringify([
          { op: "add", path: `${innermost}/-`, value: [] },
        ]),
      },
      expected: validationFailed,
      context: "a patch that nests the resource too deep",
    });
  }
};

const idLength: Case = async (scope) => {
  const { send } = scope;
  const longest = WIDE.repeat(LIMITS.idLength);
  const widestType = WIDE.repeat(LIMITS.typeLength);
  const write = (type: string) => ({
    method: "PUT",
    ...json({ type, body: { title: "Longest" } }),
  });
  expect((await send(longest, write(widestType))).status).toBe(200);
  expect(await read(scope, longest)).toMatchObject({
    id: { id: longest },
    type: widestType,
  });
  if (advertises(scope, "core.enumerate")) {
    for (const match of ["exact", "is-a"]) {
      const where = [{ kind: "is-type", type: { type: widestType }, match }];
      const listed = await drain(scope, `-/enumerate?${query("where", where)}`);
      expect(listed.map(({ id }) => id.id)).toStrictEqual([longest]);
    }
  }
  const overlong = `${longest}${WIDE}`;
  await expectProblem(await send(overlong), invalidParameter, "get");
  await expectProblem(
    await send(overlong, write("note")),
    invalidParameter,
    "put",
  );
  expect((await send(longest.slice(1))).status).toBe(404);
  await expectRefusedWrite({
    scope,
    path: longest,
    init: write(`${widestType}${WIDE}`),
    expected: validationFailed,
    context: "a type one unit too long",
  });
  if (advertises(scope, "core.create")) {
    const create = (requestedId: unknown) =>
      send("-/create", {
        method: "POST",
        ...json({ type: "note", body: {}, requestedId }),
      });
    await expectProblem(
      await create({ kind: "exact", value: overlong }),
      invalidParameter,
      "an exact requested id",
    );
    // An allocated id needs room for a separator and a generated segment.
    await expectProblem(
      await create({ kind: "prefix", value: longest }),
      invalidParameter,
      "a prefix with no room",
    );
    const roomy = await create({ kind: "prefix", value: "short" });
    expect(roomy.status).toBe(201);
    const allocated = await bodyOf(roomy, resourceRefSchema);
    expect(allocated.id.startsWith("short/")).toBe(true);
  }
};

export const limitCases: Readonly<Record<string, Case>> = {
  "wire.request-size": requestSize,
  "wire.json-depth": jsonDepth,
  "wire.id-length": idLength,
};
