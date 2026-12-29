import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";
import { z } from "zod";

import type { TypeGraphStore } from "../../src/adapters/typegraph.ts";
import { importReportSchema } from "../../src/contracts/transfer.ts";
import { CORE, MODEL } from "../../src/domain/packages/authorities.ts";
import { MEDIA_TYPE_AUTHORITY } from "../../src/domain/packages/resolution.ts";
import { requireDefined } from "../../src/result.ts";
import { core, resourceOf } from "./core-calls.ts";
import { acmeAuthority, trackerPackage } from "./host-package.ts";
import {
  bodyOf,
  expectProblem,
  JSONL_TYPE,
  jsonOf,
  linesOf,
  SCOPE_URL,
  serve,
} from "./http-fixture.ts";
import { everyResource, storageEngines, withStore } from "./storage-engines.ts";

// Data sent without the packages that define it, between two scopes that have
// installed them.

const UNSAFE = { status: 409, code: "referential-integrity" } as const;
const POLICIES = ["fail", "skip", "replace"] as const;
const FOREIGN = "https://elsewhere.test/scope/";

const recordSchema = z.looseObject({
  id: z.looseObject({ id: z.string() }),
  body: z.looseObject({}).optional(),
});
const openingSchema = z.looseObject({
  kind: z.literal("data-export-begin"),
  requirements: z.array(
    z.looseObject({ authority: z.string(), documentSha256: z.string() }),
  ),
});
type File = Readonly<{
  opening: z.infer<typeof openingSchema>;
  records: ReadonlyArray<z.infer<typeof recordSchema>>;
}>;

async function readFile(store: TypeGraphStore, limit = ""): Promise<File> {
  const { send } = serve({ store, baseUrl: "https://source.test/scope/" });
  const lines: unknown[] = [];
  let next: string | undefined = `-/export?dataOnly=true${limit}`;
  while (next !== undefined) {
    const reply = await send(next);
    expect(reply.status).toBe(200);
    lines.push(...(await linesOf(reply, z.unknown())));
    const [, link] =
      /<([^>]*)>; rel="next"/u.exec(reply.headers.get("link") ?? "") ?? [];
    next = link;
  }
  expect(lines.pop()).toStrictEqual({
    kind: "export-end",
    count: lines.length - 1,
  });
  return {
    opening: openingSchema.parse(lines[0]),
    records: lines.slice(1).map((line) => recordSchema.parse(line)),
  };
}

const textOf = ({ opening, records }: File): string =>
  [opening, ...records, { kind: "export-end", count: records.length }]
    .map((line) => `${JSON.stringify(line)}\n`)
    .join("");

const sending = (
  store: TypeGraphStore,
  file: File,
  query = "",
): Promise<Response> =>
  serve({ store }).send(`-/import?${query}`, {
    method: "POST",
    headers: { "content-type": JSONL_TYPE },
    body: textOf(file),
  });

const idsOf = async (store: TypeGraphStore): Promise<ReadonlyArray<string>> =>
  (await everyResource(store)).map(({ id }) => id.id);

const exact = (value: string) => ({ kind: "exact", value });
const create = async (
  store: TypeGraphStore,
  id: string,
  args: Readonly<Record<string, unknown>>,
) =>
  resourceOf(await core(store, "create", { requestedId: exact(id), ...args }));

// Two sagas, a ticket that links and refers to them, and an ad hoc resource
// under the name of an installed type.
async function seed(store: TypeGraphStore): Promise<void> {
  for (const id of ["e", "f"])
    await create(store, id, { type: "Saga", body: { title: id } });
  await create(store, "t", {
    type: "Ticket",
    body: {
      title: "t",
      epic: { id: "e" },
      blocks: [{ target: { id: "f" } }],
      seeAlso: { id: "f" },
    },
  });
  await create(store, "x", {
    type: "Ticket",
    authority: null,
    body: { epic: { id: "nowhere", rev: "r" } },
  });
}

const withRecord = (file: File, id: string, change: object): File => ({
  ...file,
  records: file.records.map((record) =>
    record.id.id === id ?
      recordSchema.parse({
        ...record,
        ...change,
        ...("body" in change ?
          { body: { ...record.body, ...z.looseObject({}).parse(change.body) } }
        : {}),
      })
    : record,
  ),
});

describe.each(storageEngines)("a data-only file from $name", (engine) => {
  const opened = () => engine.open({ packages: [trackerPackage()] });

  it("carries data into a scope that installed the same packages", async () => {
    await withStore(opened(), (source) =>
      withStore(opened(), async (target) => {
        await seed(source);
        const file = await readFile(source);
        const authority = requireDefined(
          [...source.catalog.types.values()].find(
            ({ type }) => type.type === "Saga",
          ),
          "The type of a saga",
        ).type.authority;
        expect(file.opening.requirements.map((item) => item.authority)).toEqual(
          [CORE, MODEL, authority].toSorted(),
        );
        for (const { authority: named, documentSha256 } of file.opening
          .requirements) {
          const { document } = z
            .looseObject({ document: z.string() })
            .parse(
              source.descriptors.find(
                ({ type, body }) =>
                  type === "PackageDefinition" &&
                  z.looseObject({}).parse(body)["packageAuthority"] === named,
              )?.body,
            );
          expect(documentSha256).toBe(
            createHash("sha256").update(document).digest("hex"),
          );
        }
        // Segments join to the same records behind one opening.
        const { records } = await readFile(source, "&limit=1");
        expect(records).toStrictEqual(file.records);

        await create(target, "kept", { type: "Saga", body: { title: "kept" } });
        const report = async (query: string) =>
          bodyOf(await sending(target, file, query), importReportSchema);
        expect(await report("dryRun=true")).toMatchObject({ created: 4 });
        expect(await idsOf(target)).toEqual(["kept"]);
        expect(await report("")).toMatchObject({ imported: 4, created: 4 });
        expect(await idsOf(target)).toEqual(["e", "f", "kept", "t", "x"]);
        const adHoc = (await everyResource(target)).find(
          ({ id }) => id.id === "x",
        );
        expect(adHoc).toMatchObject({ type: "Ticket" });
        expect(adHoc).not.toHaveProperty("authority");
        expect(await report("")).toMatchObject({ imported: 4, unchanged: 4 });
      }),
    );
  });

  it("is one empty file when there is no data", async () => {
    await withStore(opened(), async (store) => {
      const file = await readFile(store);
      expect(file).toMatchObject({
        opening: { requirements: [] },
        records: [],
      });
      const reply = await sending(store, file);
      expect(await bodyOf(reply, importReportSchema)).toMatchObject({
        imported: 0,
      });
    });
  });

  it.each([
    ["a pin", { type: "Ticket", seeAlso: true }],
    [
      "a reference to nothing",
      {
        type: "Ticket",
        body: { title: "t", epic: { id: "e" } },
        dangling: true,
      },
    ],
    [
      "a type no package defines",
      {
        type: "text/plain",
        authority: MEDIA_TYPE_AUTHORITY,
        body: { text: "x" },
      },
    ],
  ] as const)("is refused for %s", async (_name, sample) => {
    await withStore(opened(), async (store) => {
      const saga = await create(store, "e", {
        type: "Saga",
        body: { title: "e" },
      });
      const { seeAlso, dangling, ...args } = {
        seeAlso: false,
        dangling: false,
        ...sample,
      };
      await create(store, "t", {
        ...args,
        ...(seeAlso ?
          { body: { title: "t", seeAlso: { id: "e", rev: saga.id.rev } } }
        : dangling ? { body: { title: "t", seeAlso: { id: "e" } } }
        : {}),
      });
      if (dangling) await core(store, "delete", { target: { id: "e" } });
      await expectProblem(
        await serve({ store }).send("-/export?dataOnly=true"),
        UNSAFE,
      );
    });
  });

  it("enters whole or not at all, whatever the conflict policy", async () => {
    await withStore(opened(), (source) =>
      withStore(opened(), async (target) => {
        await seed(source);
        const file = await readFile(source);
        const { opening } = file;
        const requiring = (
          change: (
            items: File["opening"]["requirements"],
          ) => File["opening"]["requirements"],
        ): File => ({
          ...file,
          opening: { ...opening, requirements: change(opening.requirements) },
        });
        // An ordinary conflict comes first in the file, and still waits.
        await create(target, "e", { type: "Saga", body: { title: "other" } });
        const before = await everyResource(target);
        const cases: ReadonlyArray<readonly [string, File]> = [
          ["a requirement left out", requiring((items) => items.slice(1))],
          [
            "another document",
            requiring((items) =>
              items.map((item) => ({
                ...item,
                documentSha256: "0".repeat(64),
              })),
            ),
          ],
          [
            "another version",
            requiring((items) =>
              items.map((item) => ({ ...item, version: "9.9.9" })),
            ),
          ],
          [
            "a requirement too many",
            requiring((items) => [
              ...items,
              { ...requireDefined(items[0], "One"), authority: "urn:x:extra" },
            ]),
          ],
          [
            "a pin",
            withRecord(file, "t", { body: { seeAlso: { id: "f", rev: "r" } } }),
          ],
          [
            "no such target",
            withRecord(file, "t", { body: { seeAlso: { id: "gone" } } }),
          ],
          [
            "a target of another type",
            withRecord(file, "t", { body: { epic: { id: "t" } } }),
          ],
          [
            "this scope spelled out",
            withRecord(file, "t", {
              body: { seeAlso: { scope: SCOPE_URL, id: "f" } },
            }),
          ],
          [
            "its last slash left off",
            withRecord(file, "t", {
              body: { seeAlso: { scope: SCOPE_URL.slice(0, -1), id: "f" } },
            }),
          ],
          [
            "the source spelled out",
            withRecord(file, "t", {
              body: {
                seeAlso: { scope: "https://source.test/scope/", id: "f" },
              },
            }),
          ],
          [
            "this scope by its lasting name",
            withRecord(file, "t", {
              body: { seeAlso: { scope: target.scope, id: "f" } },
            }),
          ],
          [
            "a record of a named scope",
            withRecord(file, "x", { id: { scope: FOREIGN, id: "x" } }),
          ],
          [
            "a reserved identity",
            withRecord(file, "x", { id: { id: "sys/x" } }),
          ],
          [
            "an authority not installed",
            withRecord(file, "x", { authority: acmeAuthority("absent") }),
          ],
          [
            "a package's own record",
            withRecord(file, "x", { type: "Package", authority: MODEL }),
          ],
        ];
        for (const [name, unsafe] of cases)
          for (const policy of POLICIES)
            for (const dryRun of [true, false])
              await expectProblem(
                await sending(
                  target,
                  unsafe,
                  `conflict=${policy}&dryRun=${dryRun}`,
                ),
                UNSAFE,
                `${name}, ${policy}`,
              );
        await expectProblem(
          await sending(target, withRecord(file, "x", { current: false })),
          { status: 400, code: "invalid-parameter" },
        );
        expect(await everyResource(target)).toStrictEqual(before);
        const elsewhere = { scope: FOREIGN, id: "f", rev: "r" };
        const foreign = withRecord(file, "t", {
          body: { epic: { id: "e" }, notes: "n" },
        });
        expect(
          await bodyOf(
            await sending(
              target,
              withRecord(foreign, "x", { body: { elsewhere } }),
              "conflict=replace",
            ),
            importReportSchema,
          ),
        ).toMatchObject({ imported: 4, updated: 1, created: 3 });
      }),
    );
  });

  it("is refused when a record it keeps names one it skips", async () => {
    await withStore(opened(), (source) =>
      withStore(opened(), async (target) => {
        await seed(source);
        const file = await readFile(source);
        await create(target, "x", { type: "note", body: { mine: true } });
        // Nothing refers to `x`, so skipping it leaves the rest whole.
        expect(
          await bodyOf(
            await sending(target, file, "conflict=skip&dryRun=true"),
            importReportSchema,
          ),
        ).toMatchObject({
          created: 3,
          skipped: 1,
          conflicts: [{ id: { id: "x" } }],
        });
        await create(target, "f", { type: "Saga", body: { title: "mine" } });
        await expectProblem(
          await sending(target, file, "conflict=skip"),
          UNSAFE,
        );
        expect(await idsOf(target)).toEqual(["f", "x"]);
        const failed = await sending(target, file);
        expect(await bodyOf(failed, importReportSchema)).toMatchObject({
          imported: 0,
        });
      }),
    );
  });

  it.each([
    ["a broken line", (lines: ReadonlyArray<string>) => [...lines, "{"]],
    ["a blank line", (lines: ReadonlyArray<string>) => [...lines, ""]],
    ["no closing", (lines: ReadonlyArray<string>) => lines.slice(0, -1)],
    [
      "a miscount",
      (lines: ReadonlyArray<string>) =>
        lines.toSpliced(-1, 1, '{"kind":"export-end","count":9}'),
    ],
    [
      "a line that is no resource",
      (lines: ReadonlyArray<string>) => lines.toSpliced(1, 0, "{}"),
    ],
  ])("is an invalid parameter with %s", async (_name, broken) => {
    await withStore(opened(), async (store) => {
      await seed(store);
      const lines = textOf(await readFile(store))
        .trimEnd()
        .split("\n");
      const { send } = serve({ store });
      const post = (path: string, part: ReadonlyArray<string>) =>
        send(path, {
          method: "POST",
          headers: { "content-type": JSONL_TYPE, "bdp-import-key": "k" },
          body: part.map((line) => `${line}\n`).join(""),
        });
      const invalid = { status: 400, code: "invalid-parameter" };
      await expectProblem(await post("-/import", broken(lines)), invalid);
    });
  });

  it("stays an invalid parameter in a later segment, which has no opening", async () => {
    await withStore(opened(), async (store) => {
      await seed(store);
      const lines = textOf(await readFile(store))
        .trimEnd()
        .split("\n");
      const { send } = serve({ store });
      const part = (text: string): RequestInit => ({
        method: "POST",
        headers: { "content-type": JSONL_TYPE },
        body: text,
      });
      const first = part(`${lines.slice(0, 2).join("\n")}\n`);
      const begun = await send("-/import?segmented=true", {
        ...first,
        headers: { "content-type": JSONL_TYPE, "bdp-import-key": "k" },
      });
      const { next } = await bodyOf(begun, z.looseObject({ next: z.string() }));
      await expectProblem(await send(next, part("{\n")), {
        status: 400,
        code: "invalid-parameter",
      });
    });
  });

  it("is checked whole however many segments bring it", async () => {
    await withStore(opened(), (source) =>
      withStore(opened(), async (target) => {
        await seed(source);
        const good = await readFile(source);
        const bad = withRecord(good, "x", { id: { id: "sys/x" } });
        const upload = async (file: File, key: string): Promise<Response> => {
          const { send } = serve({ store: target });
          const lines = textOf(file).trimEnd().split("\n");
          const post = (
            path: string,
            part: ReadonlyArray<string>,
            first = false,
          ) =>
            send(path, {
              method: "POST",
              headers: {
                "content-type": JSONL_TYPE,
                ...(first ? { "bdp-import-key": key } : {}),
              },
              body: part.map((line) => `${line}\n`).join(""),
            });
          const begun = await post(
            "-/import?segmented=true",
            lines.slice(0, 3),
            true,
          );
          expect(begun.status).toBe(202);
          const progress = jsonOf(
            await begun.text(),
            z.strictObject({ receivedThrough: z.literal(2), next: z.string() }),
          );
          expect(await idsOf(target)).toEqual([]);
          return post(progress.next, lines.slice(3));
        };
        await expectProblem(await upload(bad, "bad"), UNSAFE);
        expect(await idsOf(target)).toEqual([]);
        expect(
          await bodyOf(await upload(good, "good"), importReportSchema),
        ).toMatchObject({ created: 4 });
      }),
    );
  });
});
