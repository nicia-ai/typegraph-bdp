import { z } from "zod";

import { type JsonValue, jsonValueSchema } from "../../src/contracts.ts";
import { compareCodeUnits } from "../../src/domain/compare.ts";
import { isJsonArray, isJsonObject } from "../../src/domain/json.ts";
import { parseJsonWith } from "../../src/parsing.ts";

// The vendored upstream contract: its pin, and whether the generated package
// bundle agrees with its own manifest and with the pinned sources.

const nonblank = z.string().trim().min(1);
const sha1 = z.string().regex(/^[0-9a-f]{40}$/u);
const sha256 = z.string().regex(/^[0-9a-f]{64}$/u);
const artifact = {
  path: nonblank,
  local: z.string().regex(/^(?:combined\/)?[A-Za-z0-9][A-Za-z0-9.-]*$/u),
  gitBlob: sha1,
  sha256,
};
const pinnedFileSchema = z
  .strictObject({
    ...artifact,
    role: z.enum(["normative", "bundle", "license"]),
  })
  .readonly();

export const pinSchema = z
  .strictObject({
    repository: z.literal("https://github.com/gastownhall/bdp"),
    commit: sha1,
    stage: z.literal("candidate"),
    profile: nonblank,
    files: z.array(pinnedFileSchema).nonempty().readonly(),
  })
  .readonly();
export type Pin = z.infer<typeof pinSchema>;

const BUNDLE = "combined/";
const MANIFEST = `${BUNDLE}manifest.json`;
const WIRE_SOURCE = "wire.lumen.md";
const definitionName = /^#\/\$defs\/(.+)$/u;

const manifestSchema = z
  .strictObject({
    profile: nonblank,
    sources: z.record(nonblank, sha256),
    authorities: z.record(nonblank, nonblank),
    sha256: z.record(nonblank, sha256),
  })
  .readonly();
const definitionsSchema = z.looseObject({
  $defs: z.record(z.string(), jsonValueSchema),
});
const memberSchema = z.looseObject({
  packageAuthority: nonblank,
  memberName: nonblank,
  declaration: nonblank,
});
// Invoke dispatches to the operation it addresses, so it states no format of
// its own. Every other member states what it answers with.
const operationSchema = z.discriminatedUnion("transport", [
  memberSchema.extend({
    transport: z.literal("Dispatch"),
    intrinsic: z.literal("call"),
    requestFormat: z.undefined().optional(),
    responseFormat: z.undefined().optional(),
  }),
  memberSchema.extend({
    transport: z.enum(["Call", "GET", "POST"]),
    responseFormat: z.array(nonblank).nonempty(),
  }),
]);
const namesSchema = z.record(nonblank, z.array(nonblank));

type Files = ReadonlyMap<string, string>;

function parsed<S extends z.ZodType>(
  files: Files,
  local: string,
  schema: S,
): z.output<S> {
  const result = parseJsonWith(files.get(local) ?? "", schema);
  if (!result.ok) throw new TypeError(`${local}: ${result.error}`);
  return result.value;
}

// Every definition a document names through a `#/$defs/…` pointer.
function namedDefinitions(value: JsonValue): ReadonlyArray<string> {
  if (typeof value === "string") {
    const name = definitionName.exec(value)?.[1];
    return name === undefined ? [] : [name];
  }
  if (isJsonArray(value)) return value.flatMap(namedDefinitions);
  return isJsonObject(value) ?
      Object.values(value).flatMap(namedDefinitions)
    : [];
}

// The entries on which two digest maps disagree.
function digestFaults(
  input: Readonly<{
    label: string;
    stated: Readonly<Record<string, string>>;
    pinned: Readonly<Record<string, string>>;
  }>,
): ReadonlyArray<string> {
  const { label, stated, pinned } = input;
  return [...new Set([...Object.keys(stated), ...Object.keys(pinned)])]
    .filter((name) => stated[name] !== pinned[name])
    .map((name) => `the manifest and the pin disagree on ${label} ${name}`);
}

const digestsOf = (
  files: Pin["files"],
  nameOf: (file: Pin["files"][number]) => string,
): Readonly<Record<string, string>> =>
  Object.fromEntries(files.map((file) => [nameOf(file), file.sha256]));

function problemCodeFaults(
  source: string,
  definition: JsonValue | undefined,
): ReadonlyArray<string> {
  const declaration = /^type ProblemCode is (.+)$/mu.exec(source)?.[1] ?? "";
  const declared = [...declaration.matchAll(/"([^"]+)"/gu)].map(
    ([, code]) => code,
  );
  const projected = z
    .object({ anyOf: z.array(z.object({ const: z.string() })) })
    .safeParse(definition).data;
  const codes = projected?.anyOf.map((arm) => arm.const) ?? [];
  return (
      declared.length > 0 && JSON.stringify(declared) === JSON.stringify(codes)
    ) ?
      []
    : ["the schema's ProblemCode differs from its declaration"];
}

// Where the pinned bundle contradicts its manifest, its sources or itself.
export function bundleFaults(
  input: Readonly<{ pin: Pin; files: Files }>,
): ReadonlyArray<string> {
  const { pin, files } = input;
  const manifest = parsed(files, MANIFEST, manifestSchema);
  const schema = parsed(files, `${BUNDLE}set1.schema.json`, definitionsSchema);
  const rawOperations = parsed(
    files,
    `${BUNDLE}operations.json`,
    jsonValueSchema,
  );
  const operations = z.record(nonblank, operationSchema).parse(rawOperations);
  const closures = ["closure.json", "schema-refs.json"].flatMap((name) =>
    Object.entries(parsed(files, `${BUNDLE}${name}`, namesSchema)).flat(2),
  );
  const missing = new Set(
    [
      ...namedDefinitions(schema.$defs),
      ...namedDefinitions(rawOperations),
      ...closures,
    ].filter((name) => !Object.hasOwn(schema.$defs, name)),
  );
  return [
    ...(manifest.profile === pin.profile ?
      []
    : [`the bundle's profile is ${manifest.profile}, not ${pin.profile}`]),
    ...digestFaults({
      label: "source",
      stated: manifest.sources,
      pinned: digestsOf(
        pin.files.filter(({ role }) => role === "normative"),
        ({ path }) => path,
      ),
    }),
    ...digestFaults({
      label: "payload",
      stated: manifest.sha256,
      pinned: digestsOf(
        pin.files.filter(
          ({ role, local }) => role === "bundle" && local !== MANIFEST,
        ),
        ({ local }) => local.slice(BUNDLE.length),
      ),
    }),
    ...[...missing]
      .toSorted(compareCodeUnits)
      .map((name) => `the bundle names an undefined schema ${name}`),
    ...Object.entries(operations).flatMap(([id, operation]) => {
      const [name = "", member] = id.split("/");
      const agrees =
        member === operation.memberName &&
        operation.packageAuthority === manifest.authorities[name] &&
        operation.declaration ===
          `${name}.yaml#/operations/${operation.memberName}`;
      return agrees ?
          []
        : [`operation ${id} disagrees with its package or member name`];
    }),
    ...problemCodeFaults(
      files.get(WIRE_SOURCE) ?? "",
      schema.$defs["core.ProblemCode"],
    ),
  ];
}

// What a scope can offer: the intrinsics, with the features each declares,
// and the published operations.
export type Catalog = Readonly<{
  intrinsics: ReadonlyArray<string>;
  operations: ReadonlyArray<string>;
}>;

export function readCatalog(files: Files): Catalog {
  const schema = parsed(files, `${BUNDLE}set1.schema.json`, definitionsSchema);
  const properties = z.object({
    properties: z.record(z.string(), jsonValueSchema).optional(),
  });
  const intrinsics = properties.parse(
    schema.$defs["core.IntrinsicCapabilities"],
  );
  return {
    intrinsics: Object.entries(intrinsics.properties ?? {}).flatMap(
      ([name, value]) => {
        const reference = z
          .object({ $ref: z.string().regex(definitionName) })
          .safeParse(value).data?.$ref;
        const target =
          reference === undefined ? value : (
            schema.$defs[definitionName.exec(reference)?.[1] ?? ""]
          );
        const features = Object.keys(
          properties.safeParse(target).data?.properties ?? {},
        );
        return [name, ...features.map((feature) => `${name}.${feature}`)];
      },
    ),
    operations: Object.keys(
      parsed(
        files,
        `${BUNDLE}operations.json`,
        z.record(nonblank, operationSchema),
      ),
    ),
  };
}
