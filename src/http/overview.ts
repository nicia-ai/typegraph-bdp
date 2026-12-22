import type { JsonValue, LiveResource } from "../contracts.ts";
import { isJsonArray, isJsonObject, memberOf } from "../domain/json.ts";
import { escapeInline, markdownLink } from "../domain/markdown.ts";
import { localUrl } from "../domain/resource-url.ts";

// The Markdown views of the discovery reads.

export type OverviewLink = Readonly<{ label: string; url: string }>;

export function renderOverview(
  input: Readonly<{
    version: string;
    about: string | undefined;
    links: ReadonlyArray<OverviewLink>;
  }>,
): string {
  const { version, about, links } = input;
  return [
    "# Service overview",
    `BDP ${version}`,
    ...(about === undefined ? [] : [about.trim()]),
    links.map(({ label, url }) => `- ${markdownLink(label, url)}`).join("\n"),
  ]
    .join("\n\n")
    .concat("\n");
}

type Index = "types" | "operations";
const INDEXES: Readonly<
  Record<Index, Readonly<{ title: string; neutral: string }>>
> = {
  types: { title: "Types", neutral: "Installed type" },
  operations: { title: "Operations", neutral: "Installed operation" },
};

// The first paragraph of a Markdown description without its markup.
const plainSummary = (about: string): string =>
  (about.trim().split(/\n\s*\n/u)[0] ?? "")
    .replaceAll(/!?\[([^\]]*)\]\([^)]*\)/gu, "$1")
    .replaceAll(/[`*]/gu, "")
    .replaceAll(/\s+/gu, " ")
    .trim();

export const indexTitle = (index: Index): string => INDEXES[index].title;

export const indexRows = (
  index: Index,
  input: Readonly<{ members: ReadonlyArray<LiveResource>; base: string }>,
): string =>
  input.members
    .map(({ id, body }) => {
      const name = memberOf(body, "memberName");
      const about = memberOf(body, "about");
      const summary = typeof about === "string" ? plainSummary(about) : "";
      return `- ${markdownLink(typeof name === "string" ? name : id.id, localUrl(input.base, id.id))} — ${summary === "" ? INDEXES[index].neutral : escapeInline(summary)}\n`;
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
const FEATURE_LABELS: Readonly<Record<string, string>> = { sse: "SSE" };

const capitalized = (text: string): string =>
  text.slice(0, 1).toUpperCase() + text.slice(1);

// What a capability record says beyond support itself: its limit, then every
// explicit yes or no.
const featuresOf = (options: JsonValue): ReadonlyArray<string> =>
  isJsonObject(options) ?
    Object.entries(options).flatMap(([name, value]) => {
      if (name === "maxLimit" && typeof value === "number")
        return [`up to ${String(value)} per page`];
      if (typeof value !== "boolean") return [];
      const label = FEATURE_LABELS[name] ?? escapeInline(name);
      return [`${label} ${value ? "supported" : "not supported"}`];
    })
  : [];

function traitsOf(scope: JsonValue | undefined): string {
  const classes = memberOf(scope, "storageClasses");
  const revisions = memberOf(scope, "revisionModel");
  const ids = memberOf(scope, "idModel");
  const traits = [
    ...(isJsonArray(classes) && classes.length > 0 ?
      [`${classes.map(String).join(" and ")} storage`]
    : []),
    ...(typeof revisions === "string" ? [`${revisions} revisions`] : []),
    ...(typeof ids === "string" ? [`${ids} IDs`] : []),
  ];
  return traits.length === 0 ?
      ""
    : `${capitalized(escapeInline(traits.join(", ")).replaceAll("\\,", ","))}.\n`;
}

// A summary of whichever members of a capabilities body the reader selected.
export function renderCapabilities(body: JsonValue | undefined): string {
  const basis = memberOf(body, "basis");
  const bullets = INTRINSICS.flatMap((name) => {
    const options = memberOf(basis, name);
    if (options === undefined) return [];
    const features = featuresOf(options);
    return [
      `- ${capitalized(name)}${features.length === 0 ? "" : ` (${features.join(", ")})`}\n`,
    ];
  });
  return [
    "# Capabilities\n",
    traitsOf(memberOf(body, "scope")),
    bullets.join(""),
  ]
    .filter((part) => part !== "")
    .join("\n");
}
