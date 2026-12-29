import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import type { TypeGraphStore } from "../../src/adapters/typegraph.ts";
import { metadataSchema } from "../../src/contracts.ts";
import { succeed } from "../../src/engine/implementation.ts";
import { ok, requireDefined } from "../../src/result.ts";
import { acmePackage, catalogOf, SET1_IMPORTS } from "./host-package.ts";
import {
  accepting,
  bodyOf,
  expectProblem,
  JSON_TYPE,
  jsonRequest,
  serve,
} from "./http-fixture.ts";
import { storageEngines } from "./storage-engines.ts";

// The arguments of a safe Call written in its URL, against an operation that
// answers with the arguments it was given.

const TEXT = { type: "string" };
const OPTIONAL_TEXT = { ...TEXT, optional: true };
const SECRET = { $metadata: { sensitive: true } };
const echo = (parameters: object, rest: object = {}) => ({
  parameters,
  success: { type: "any" },
  safe: true,
  ...rest,
});
const OPERATIONS = {
  echo: echo({
    target: { type: "core.ref", arguments: [{ type: "any" }], optional: true },
    label: OPTIONAL_TEXT,
    tag: { type: "array", items: TEXT, optional: true },
    count: { type: "model.integer", default: 3 },
    flag: { type: "bool", optional: true },
    link: { type: "string", format: "uri", optional: true },
    format: OPTIONAL_TEXT,
    shape: { properties: { a: TEXT }, optional: true },
    token: { ...OPTIONAL_TEXT, ...SECRET },
    open: { ...OPTIONAL_TEXT, $metadata: { sensitive: false } },
  }),
  guarded: echo({ token: { ...TEXT, ...SECRET } }),
  defaulted: echo({ token: { ...TEXT, default: "none", ...SECRET } }),
  controls: echo({ "bdp-format": TEXT }),
  streamed: echo({ items: { type: "sequence", items: TEXT } }),
  shaped: echo({ shape: { properties: { a: TEXT } } }),
  unsafe: echo({ label: OPTIONAL_TEXT }, { safe: false }),
};
const installed = (operations: Readonly<Record<string, object>>) =>
  acmePackage({
    definition: { imports: SET1_IMPORTS, operations },
    operations: Object.fromEntries(
      Object.keys(operations).map((name) => [
        name,
        {
          prepare: ({ arguments: args }) =>
            ok(() => Promise.resolve(succeed(args))),
        },
      ]),
    ),
  });

const engine = requireDefined(storageEngines[0], "No storage engine");
const INVALID = { status: 400, code: "invalid-parameter" } as const;
const pathOf = (member: string, query = ""): string =>
  `sys/packages/acme/${member}/-/call${query}`;

describe("the arguments of a GET Call", () => {
  let store: TypeGraphStore;
  beforeAll(async () => {
    store = await engine.open({ packages: [installed(OPERATIONS)] });
  });
  afterAll(() => store.close());

  const get = (member: string, query?: string): Promise<Response> =>
    serve({ store }).send(pathOf(member, query), accepting(JSON_TYPE));
  const bound = async (member: string, query?: string) =>
    (
      await bodyOf(
        await get(member, query),
        z.looseObject({ value: metadataSchema }),
      )
    ).value;

  it.each([
    [
      "?target=x%2F%252D%40r+1%2B%40a%252B&label=x%40r+1%2B&tag=a+b&tag=a%2Bb&tag=a%20b",
      {
        target: { id: "x/%2D", rev: "r 1+@a%2B" },
        label: "x@r 1+",
        tag: ["a b", "a+b", "a b"],
      },
    ],
    ["?target=issues%2F17", { target: { id: "issues/17" } }],
    ["?tag=only", { tag: ["only"] }],
    ["?label=", { label: "" }],
    ["?count=1e1&flag=false", { count: 10, flag: false }],
    // A JSON Schema format only annotates.
    ["?link=next%2Fitem", { link: "next/item" }],
    ["?format=page", { format: "page" }],
    ["?open=yes", { open: "yes" }],
  ])("reads %s", async (query, expected) => {
    expect(await bound("echo", query)).toStrictEqual({ count: 3, ...expected });
  });

  it.each([
    "?target=a@",
    "?target=%40r",
    "?target=a%2F-",
    "?target=%2F%2Fremote%2Fa",
    "?count=%201",
    "?count=1.5",
    "?flag=True",
    "?shape=%7B%22a%22%3A%22b%22%7D",
    "?label=%zz",
    "?label=a&label=a",
    "?l%61bel=a&label=b",
  ])("refuses %s", async (query) => {
    await expectProblem(await get("echo", query), INVALID);
  });

  it("keeps a sensitive argument out of every URL and takes it in a POST", async () => {
    const refused = await get("echo", "?token=hunter2");
    expect(await refused.clone().text()).not.toContain("hunter2");
    await expectProblem(refused, INVALID);
    await expectProblem(await get("defaulted", "?token=none"), INVALID);
    expect(await bound("defaulted")).toStrictEqual({ token: "none" });
    const posted = await serve({ store }).send(
      pathOf("guarded"),
      jsonRequest({ arguments: { token: "hunter2" } }),
    );
    expect(posted.status).toBe(200);
  });

  const asObject = (value: string): string =>
    `?bdp-args=${encodeURIComponent(value).replaceAll("%20", "+")}`;

  it.each([
    [{ label: "A + %2B & café", tag: [] }],
    [{ shape: { a: "b" }, target: { id: "x/%2D", rev: "r 1" } }],
    [{ label: '{"a":1}', format: "page", count: 1e21 }],
    [{}],
  ])("reads the object %j as a POST would", async (value) => {
    const { send } = serve({ store });
    const text = JSON.stringify(value);
    const posted = await bodyOf(
      await send(pathOf("echo"), jsonRequest({ arguments: value })),
      z.looseObject({ outcome: z.looseObject({ value: metadataSchema }) }),
    );
    expect(await bound("echo", asObject(text))).toStrictEqual(
      posted.outcome.value,
    );
  });

  it("takes a required record, and a name that starts like a control, only in the object", async () => {
    expect(await bound("shaped", asObject('{"shape":{"a":"b"}}'))).toEqual({
      shape: { a: "b" },
    });
    await expectProblem(await get("shaped"), INVALID);
    expect(await bound("controls", asObject('{"bdp-format":"x"}'))).toEqual({
      "bdp-format": "x",
    });
    await expectProblem(await get("controls", "?bdp-format=x"), INVALID);
  });

  it.each([
    ["broken JSON", asObject("{")],
    ["no object", asObject("[]")],
    ["null", asObject("null")],
    ["nothing", "?bdp-args="],
    ["a repeated member", asObject('{"label":"a","l\\u0061bel":"b"}')],
    ["a repeated nested member", asObject('{"shape":{"a":"b","a":"c"}}')],
    ["an unknown argument", asObject('{"unknown":1}')],
    ["a whole Request", asObject('{"arguments":{"label":"a"}}')],
    ["a value of the wrong type", asObject('{"count":"3"}')],
    ["null for an optional value", asObject('{"label":null}')],
    ["a second object", `${asObject("{}")}&bdp-args=%7B%7D`],
    ["an argument beside it", `${asObject("{}")}&label=a`],
    ["a bad escape", "?bdp-args=%7B%zz"],
    ["a bad argument and a bad format", `${asObject('{"no":1}')}&bdp-format=x`],
  ])("refuses an object that is or has %s", async (_name, query) => {
    await expectProblem(await get("echo", query), INVALID);
  });

  it("keeps sensitive arguments out of the object too", async () => {
    const refused = await get("echo", asObject('{"token":"hunter2"}'));
    expect(await refused.clone().text()).not.toContain("hunter2");
    await expectProblem(refused, INVALID);
  });

  it("takes the object on a GET Call alone", async () => {
    const { send } = serve({ store });
    const query = asObject("{}");
    for (const path of ["", "-/list", "-/types", "-/export", "-/capabilities"])
      await expectProblem(await send(`${path}${query}`), INVALID, path);
    await expectProblem(
      await send(pathOf("echo", query), jsonRequest({ arguments: {} })),
      INVALID,
    );
  });

  it.each(["guarded", "streamed", "unsafe"])(
    "has no GET for %s, and says so",
    async (member) => {
      const reply = await get(member);
      expect(reply.headers.get("allow")).toBe("OPTIONS, POST");
      await expectProblem(reply, { status: 405, code: "method-not-allowed" });
    },
  );

  it("reflects the marker, and refuses one that is no Boolean", () => {
    const { operations } = catalogOf(installed(OPERATIONS));
    const parameters = [...operations.values()]
      .find(({ body }) => body.memberName === "echo")
      ?.body.signature.parameters?.map(({ name, metadata }) => [
        name,
        metadata?.["sensitive"],
      ]);
    expect(parameters).toContainEqual(["token", true]);
    expect(parameters).toContainEqual(["open", false]);
    for (const sensitive of [null, "true", 1])
      expect(() =>
        catalogOf(
          installed({
            bad: echo({ a: { ...TEXT, $metadata: { sensitive } } }),
          }),
        ),
      ).toThrow(/sensitive with a value that is no Boolean/u);
  });
});
