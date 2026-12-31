import type { Metadata } from "../../contracts.ts";
import { isJsonObject } from "../json.ts";
import { MODEL, modelMember } from "./authorities.ts";
import { registrationKey, WRITE_ACTIONS } from "./descriptors.ts";
import type { Declaration } from "./distribution.ts";
import { instantiate } from "./instances.ts";
import { isRelationship, RELATIONSHIP_BINDING } from "./lowering.ts";
import { invalidPackage, type Member } from "./namespace.ts";
import { ON_DELETE, POLICY_KEYS } from "./relationships.ts";

// The annotations BDP gives meaning to, and where each may stand. One that is
// misplaced would promise what nothing here does, so it is refused. An
// annotation nobody here knows is kept as data.

type Site =
  | "package"
  | "schema"
  | "relationship"
  | "type"
  | "operation"
  // A property, a parameter, a result or any schema nested in one.
  | "part";

const SITES: ReadonlyMap<string, Site> = new Map([
  ...WRITE_ACTIONS.map((action) => [registrationKey(action), "type"] as const),
  ...[...Object.values(POLICY_KEYS), ON_DELETE].map(
    (key) => [key, "relationship"] as const,
  ),
  [RELATIONSHIP_BINDING, "part"],
]);
const CLI_HINTS = "extern.cli";
const CLI_PATHS = "bdp.cli.paths";

function annotationProblem(
  site: Site,
  metadata: Metadata = {},
): string | undefined {
  for (const [key, value] of Object.entries(metadata)) {
    if (key === CLI_PATHS) return `${key} is written only by the service`;
    if (key === CLI_HINTS && !isJsonObject(value))
      return `${key} is a mapping of hints`;
    const allowed = SITES.get(key);
    if (allowed !== undefined && allowed !== site)
      return `${key} belongs on a ${allowed}, not a ${site}`;
  }
  return undefined;
}

const partsOf = ({
  arguments: supplied = [],
  items,
  elements = [],
  anyOf = [],
  arms = {},
  properties = {},
  additionalProperties,
}: Declaration): ReadonlyArray<Declaration> =>
  [
    ...supplied,
    items,
    ...elements,
    ...anyOf,
    ...Object.values(arms),
    ...Object.values(properties),
    additionalProperties,
  ].filter((part) => part !== undefined);

function partProblem(part: Declaration): string | undefined {
  return (
    annotationProblem("part", part.$metadata) ?? firstProblem(partsOf(part))
  );
}

function firstProblem(parts: ReadonlyArray<Declaration>): string | undefined {
  for (const part of parts) {
    const problem = partProblem(part);
    if (problem !== undefined) return problem;
  }
  return undefined;
}

function memberProblem(member: Member): string | undefined {
  if (member.kind !== "operation")
    return (
      annotationProblem(siteOf(member), member.declaration.$metadata) ??
      firstProblem(partsOf(member.declaration))
    );
  const { $metadata, parameters, success, failure, limits, returns } =
    member.declaration;
  return (
    annotationProblem("operation", $metadata) ??
    annotationProblem("part", returns?.$metadata) ??
    firstProblem(
      [...Object.values(parameters ?? {}), success, failure, limits].filter(
        (part) => part !== undefined,
      ),
    )
  );
}

function siteOf(member: Exclude<Member, { kind: "operation" }>): Site {
  if (member.kind === "type") return "type";
  const { declaration, space, path } = member;
  const sentinel =
    space.authority === MODEL && path === modelMember.relationship;
  return (
      sentinel ||
        (declaration.typeParameters === undefined &&
          isRelationship(instantiate(member)))
    ) ?
      "relationship"
    : "schema";
}

export function checkAnnotations(member: Member): void {
  const problem = memberProblem(member);
  if (problem !== undefined)
    throw invalidPackage(member.space.name, `${member.path}: ${problem}`);
}

export function checkPackageAnnotations(
  name: string,
  metadata: Metadata | undefined,
): void {
  const problem = annotationProblem("package", metadata);
  if (problem !== undefined) throw invalidPackage(name, problem);
}
