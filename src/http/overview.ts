import type { JsonValue, LiveResource, Metadata } from "../contracts.ts";
import {
  canonicalJson,
  isJsonArray,
  isJsonObject,
  memberOf,
} from "../domain/json.ts";
import { escapeInline, markdownLink } from "../domain/markdown.ts";
import { modelMember } from "../domain/packages/authorities.ts";
import { localUrl } from "../domain/resource-url.ts";

// The Markdown views of the discovery reads.

export const INDEXES = ["types", "operations"] as const;
export type Index = (typeof INDEXES)[number];
export const INDEX = {
  types: {
    title: "Types",
    neutral: "Installed type",
    member: modelMember.beadType,
  },
  operations: {
    title: "Operations",
    neutral: "Installed operation",
    member: modelMember.operation,
  },
} as const satisfies Readonly<
  Record<Index, Readonly<{ title: string; neutral: string; member: string }>>
>;

// The first paragraph of a Markdown description without its markup.
const plainSummary = (about: string): string =>
  (about.trim().split(/\n\s*\n/u)[0] ?? "")
    .replaceAll(/!?\[([^\]]*)\]\([^)]*\)/gu, "$1")
    .replaceAll(/[`*]/gu, "")
    .replaceAll(/\s+/gu, " ")
    .trim();

export const indexTitle = (index: Index): string => INDEX[index].title;

export const indexRows = (
  index: Index,
  input: Readonly<{ members: ReadonlyArray<LiveResource>; base: string }>,
): string =>
  input.members
    .map(({ id, body }) => {
      const name = memberOf(body, "memberName");
      const about = memberOf(body, "about");
      const summary = typeof about === "string" ? plainSummary(about) : "";
      return `- ${markdownLink(typeof name === "string" ? name : id.id, localUrl(input.base, id.id))} — ${summary === "" ? INDEX[index].neutral : escapeInline(summary)}\n`;
    })
    .join("");

export function renderIndex(
  index: Index,
  input: Readonly<{ members: ReadonlyArray<LiveResource>; base: string }>,
): string {
  const rows = indexRows(index, input);
  return `# ${indexTitle(index)}\n\n${rows === "" ? `No ${index} are visible.\n` : rows}`;
}

const INTRINSICS = [
  "show",
  "list",
  "revisions",
  "changes",
  "types",
  "operations",
  "export",
  "import",
  "call",
] as const;

const capitalized = (text: string): string =>
  text.slice(0, 1).toUpperCase() + text.slice(1);

// What an intrinsic's record says beyond its being offered.
const FEATURES: Readonly<Record<string, (value: JsonValue) => string>> = {
  expand: (value) => supports("expansion", value),
  history: (value) => supports("history", value),
  continuation: (value) => supports("continuation", value),
  atomic: (value) => supports("atomic", value),
  sse: (value) => supports("SSE", value),
  tracing: (value) => supports("tracing", value),
  maxResultSize: (value) => `up to ${canonicalJson(value)} matches per result`,
  maxLimit: (value) => `limit up to ${canonicalJson(value)}`,
  maxRecords: (value) => `up to ${canonicalJson(value)} records a request`,
  maxBytes: (value) => `up to ${canonicalJson(value)} bytes a request`,
  segmented: (value) =>
    `segments valid for at least ${canonicalJson(memberOf(value, "minLifetimeSeconds") ?? 0)} seconds`,
};
const supports = (feature: string, value: JsonValue): string =>
  `${feature} ${value === true ? "supported" : "not supported"}`;

const featuresOf = (options: JsonValue): ReadonlyArray<string> =>
  isJsonObject(options) ?
    Object.entries(options).flatMap(([name, value]) => {
      const feature = FEATURES[name]?.(value);
      return feature === undefined ? [] : [feature];
    })
  : [];

const textOf = (value: JsonValue | undefined, suffix: string): string[] =>
  typeof value === "string" ? [`${value} ${suffix}`] : [];

function traitsOf(scope: JsonValue | undefined): string {
  const classes = memberOf(scope, "storageClasses");
  const provenance = memberOf(scope, "provenance");
  const traits = [
    ...(isJsonArray(classes) && classes.length > 0 ?
      [`${classes.map(String).join(" and ")} storage`]
    : []),
    ...textOf(memberOf(scope, "revisionModel"), "revisions"),
    ...textOf(memberOf(scope, "idModel"), "IDs"),
    ...(provenance === undefined ? [] : [supports("provenance", provenance)]),
  ];
  return `${capitalized(traits.join(", "))}.\n`;
}

// A summary of a capabilities record, whose front matter holds all of it.
export function renderCapabilities(capabilities: Metadata): string {
  const intrinsics = memberOf(capabilities, "intrinsics");
  const bullets = INTRINSICS.flatMap((name) => {
    const options = memberOf(intrinsics, name);
    if (options === undefined) return [];
    const features = featuresOf(options);
    return [
      `- ${capitalized(name)}${features.length === 0 ? "" : ` (${features.join(", ")})`}\n`,
    ];
  });
  return [
    "# Capabilities\n",
    traitsOf(memberOf(capabilities, "scope")),
    bullets.join(""),
  ].join("\n");
}
