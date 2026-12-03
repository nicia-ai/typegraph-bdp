import fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  type JsonValue,
  type Metadata,
  metadataSchema,
  type Resource,
} from "../../src/contracts.ts";
import { isJsonObject } from "../../src/domain/resource-value.ts";
import { projectResource } from "../../src/domain/selector.ts";
import { parseJson } from "../../src/parsing.ts";
import { propertyRuns } from "./property-budget.ts";

const resource: Resource = {
  id: { id: "item", rev: "r1" },
  type: "note",
  body: {
    title: "Check the wire",
    tags: ["t0", "t1", "t2", "t3"],
    nested: { a: 1, b: { c: true } },
    "a/b": "slash",
    "m~n": "tilde",
  },
  metadata: { owner: "me" },
  storageClass: "durable",
};

type Path = ReadonlyArray<string>;

function pointer(path: Path): string {
  return path
    .map((key) => `/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`)
    .join("");
}

function resolve(
  value: JsonValue | undefined,
  path: Path,
): JsonValue | undefined {
  let node = value;
  for (const key of path) {
    if (node === undefined || !isJsonObject(node) || !Object.hasOwn(node, key))
      return undefined;
    node = node[key];
  }
  return node;
}

// Paths that pass only through objects, paired with whether the node is a leaf there.
function objectPaths(
  value: JsonValue,
  prefix: Path = [],
): { path: Path; leaf: boolean }[] {
  if (!isJsonObject(value) || Object.keys(value).length === 0)
    return [{ path: prefix, leaf: true }];
  return [
    { path: prefix, leaf: false },
    ...Object.entries(value).flatMap(([key, item]) =>
      objectPaths(item, [...prefix, key]),
    ),
  ];
}

function isPrefix(prefix: Path, path: Path): boolean {
  return (
    prefix.length <= path.length && prefix.every((key, i) => path[i] === key)
  );
}

type Generated = Readonly<{ value: Resource; document: Metadata }>;

const resourceArbitrary = fc
  .dictionary(fc.string({ maxLength: 4 }), fc.jsonValue({ maxDepth: 3 }), {
    maxKeys: 5,
  })
  .map((generated): Generated => {
    // Parsing rebuilds generated null-prototype objects as the plain objects JSON yields.
    const body = metadataSchema.parse(generated);
    return {
      value: { id: { id: "item", rev: "r1" }, type: "note", body },
      document: { id: { id: "item", rev: "r1" }, type: "note", body },
    };
  });

function withPaths(
  select: (path: Path) => boolean,
): fc.Arbitrary<readonly [Generated, Path[]]> {
  return resourceArbitrary.chain((generated) =>
    fc.tuple(
      fc.constant(generated),
      fc.subarray(
        objectPaths(generated.document)
          .map(({ path }) => path)
          .filter(select),
      ),
    ),
  );
}

describe("resource projection", () => {
  it("keeps only included subtrees and always keeps id and type", () => {
    expect(
      projectResource(resource, { include: ["/body/title", "/body/nope"] }),
    ).toStrictEqual({
      id: resource.id,
      type: "note",
      body: { title: "Check the wire" },
    });
    expect(
      projectResource(resource, { include: ["/metadata/owner"] }),
    ).toStrictEqual({
      id: resource.id,
      type: "note",
      metadata: { owner: "me" },
    });
  });

  it("applies omit after include and never drops id or type", () => {
    expect(
      projectResource(resource, {
        include: ["/body/nested"],
        omit: ["/body/nested/b", "/id", "/type"],
      }),
    ).toStrictEqual({
      id: resource.id,
      type: "note",
      body: { nested: { a: 1 } },
    });
    expect(projectResource(resource, { omit: [""] })).toStrictEqual({
      id: resource.id,
      type: "note",
    });
  });

  it("treats the root pointer and an empty projection as the whole representation", () => {
    expect(projectResource(resource, { include: [""] })).toStrictEqual(
      resource,
    );
    expect(projectResource(resource, {})).toStrictEqual(resource);
    expect(projectResource(resource, { omit: [] })).toStrictEqual(resource);
  });

  it("lets a shallower include win over a deeper one", () => {
    expect(
      projectResource(resource, {
        include: ["/body/nested/b", "/body/nested"],
      }),
    ).toStrictEqual({
      id: resource.id,
      type: "note",
      body: { nested: { a: 1, b: { c: true } } },
    });
  });

  it("selects array elements by their original index", () => {
    const include = projectResource(resource, {
      include: [
        "/body/tags/2",
        "/body/tags/0",
        "/body/tags/-",
        "/body/tags/01",
      ],
    });
    expect(include["body"]).toStrictEqual({ tags: ["t0", "t2"] });
    const omit = projectResource(resource, {
      omit: ["/body/tags/0", "/body/tags/2"],
    });
    expect(resolve(omit, ["body", "tags"])).toStrictEqual(["t1", "t3"]);
  });

  it("decodes escaped pointer segments", () => {
    expect(
      projectResource(resource, { include: ["/body/a~1b", "/body/m~0n"] })[
        "body"
      ],
    ).toStrictEqual({ "a/b": "slash", "m~n": "tilde" });
  });

  it("keeps a member named __proto__ as data", () => {
    const parsed = parseJson('{"__proto__":{"x":1},"y":2}');
    const body = metadataSchema.parse(parsed.ok ? parsed.value : undefined);
    const value: Resource = { id: { id: "item" }, type: "note", body };
    const projected = projectResource(value, { include: ["/body/__proto__"] });
    const projectedBody = projected["body"];
    expect(
      projectedBody !== undefined &&
        isJsonObject(projectedBody) &&
        Object.hasOwn(projectedBody, "__proto__"),
    ).toBe(true);
    expect(JSON.stringify(projected)).toBe(
      '{"id":{"id":"item"},"type":"note","body":{"__proto__":{"x":1}}}',
    );
  });

  it("preserves every included object path and nothing outside them", () => {
    fc.assert(
      fc.property(
        withPaths(() => true),
        ([{ value, document }, paths]) => {
          const projected = projectResource(value, {
            include: paths.map(pointer),
          });
          for (const path of paths)
            expect(resolve(projected, path)).toStrictEqual(
              resolve(document, path),
            );
          for (const { path, leaf } of objectPaths(projected)) {
            const kept =
              path.length === 0 ||
              path[0] === "id" ||
              path[0] === "type" ||
              paths.some(
                (included) =>
                  isPrefix(included, path) || isPrefix(path, included),
              );
            expect({ path, leaf, kept }).toStrictEqual({
              path,
              leaf,
              kept: true,
            });
          }
        },
      ),
      { numRuns: propertyRuns({ ci: 100, local: 300 }) },
    );
  });

  it("removes every omitted object path and keeps every other leaf", () => {
    fc.assert(
      fc.property(
        withPaths((path) => path[0] === "body"),
        ([{ value, document }, paths]) => {
          const projected = projectResource(value, {
            omit: paths.map(pointer),
          });
          expect(projected["id"]).toStrictEqual(value.id);
          expect(projected["type"]).toBe(value.type);
          for (const path of paths)
            expect(resolve(projected, path)).toBeUndefined();
          for (const { path, leaf } of objectPaths(document)) {
            if (!leaf || paths.some((omitted) => isPrefix(omitted, path)))
              continue;
            expect({ path, found: resolve(projected, path) }).toStrictEqual({
              path,
              found: resolve(document, path),
            });
          }
        },
      ),
      { numRuns: propertyRuns({ ci: 100, local: 300 }) },
    );
  });
});
