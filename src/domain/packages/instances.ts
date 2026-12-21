import type { JsonValue } from "../../contracts.ts";
import { canonicalJson, toJson } from "../json.ts";
import { CORE, MODEL, modelMember } from "./authorities.ts";
import type { Declaration } from "./distribution.ts";
import {
  invalidPackage,
  type Namespace,
  type ValueMember,
  valueMember,
} from "./namespace.ts";

// A declaration read where it stands: the names in scope there and what each
// type parameter of the enclosing generic declaration is bound to.
export type Scoped = Readonly<{
  declaration: Declaration;
  space: Namespace;
  module: ReadonlyArray<string>;
  bindings: ReadonlyMap<string, Scoped>;
}>;

const BUILT_INS = [
  "string",
  "number",
  "integer",
  "bool",
  "bytes",
  "any",
  "null",
  "array",
  "sequence",
  "stream",
  "set",
  "ref",
] as const;
export type BuiltIn = (typeof BUILT_INS)[number];
const builtIns: ReadonlyMap<string, BuiltIn> = new Map(
  BUILT_INS.map((name) => [name, name]),
);

// A named value declaration with its type arguments supplied.
export type Instance = Readonly<{
  name: string;
  member: ValueMember;
  scoped: Scoped;
}>;

export type Target =
  | Readonly<{ kind: "built-in"; name: BuiltIn }>
  | Readonly<{ kind: "instance"; instance: Instance }>;

export function within(scoped: Scoped, declaration: Declaration): Scoped {
  return { ...scoped, declaration };
}

// A declaration that only names a type parameter is what the parameter is
// bound to. It may add no constraint of its own.
export function dereference(scoped: Scoped): Scoped {
  const { type } = scoped.declaration;
  const bound = type === undefined ? undefined : scoped.bindings.get(type);
  return bound ?? scoped;
}

// What the `type` of a declaration names. A built-in yields to a declaration
// of the same name, as Core's `ref` does.
export function targetOf(scoped: Scoped, name: string): Target {
  const builtIn = builtIns.get(name);
  if (
    builtIn !== undefined &&
    !scoped.space.members.has(name) &&
    !scoped.module.some((_, depth) =>
      scoped.space.members.has(
        [...scoped.module.slice(0, depth + 1), name].join("/"),
      ),
    )
  )
    return { kind: "built-in", name: builtIn };
  return {
    kind: "instance",
    instance: instantiate(
      valueMember(scoped, name),
      (scoped.declaration.arguments ?? []).map((argument) =>
        dereference(within(scoped, argument)),
      ),
    ),
  };
}

export function instantiate(
  member: ValueMember,
  supplied: ReadonlyArray<Scoped> = [],
): Instance {
  const { space, module, path, declaration } = member;
  const parameters = Object.keys(declaration.typeParameters ?? {});
  if (parameters.length !== supplied.length)
    throw invalidPackage(
      space.name,
      `${path} takes ${parameters.length} type arguments, not ${supplied.length}`,
    );
  const bindings = new Map(
    supplied.flatMap((argument, index) => {
      const parameter = parameters[index];
      return parameter === undefined ? [] : [[parameter, argument] as const];
    }),
  );
  return {
    name: [`${space.name}.${path}`, ...supplied.map(nameOf)].join("__"),
    member,
    scoped: { declaration, space, module, bindings },
  };
}

// Distinguishes the instances of one generic declaration.
function nameOf(scoped: Scoped): string {
  const { declaration } = scoped;
  const { type, arguments: supplied, $metadata, ...constraints } = declaration;
  if (type === undefined || Object.keys(constraints).length > 0) {
    const json: JsonValue = toJson(declaration) ?? null;
    return `${scoped.space.name}:${canonicalJson(json)}`;
  }
  const target = targetOf(scoped, type);
  return target.kind === "built-in" ?
      [
        target.name,
        ...(supplied ?? []).map((item) =>
          nameOf(dereference(within(scoped, item))),
        ),
      ].join("__")
    : target.instance.name;
}

// The record a refinement produces: its parent's properties in order, each
// replaced by the child's declaration of that name, then the child's own.
// Every property keeps the scope it was declared in.
export type EffectiveRecord = Readonly<{
  properties: ReadonlyMap<string, Scoped>;
  additional: Scoped | undefined;
  presentation: Pick<Declaration, "title" | "body" | "show" | "list">;
}>;

export function parentOf(scoped: Scoped): Instance | undefined {
  const { refines } = scoped.declaration;
  if (refines === undefined) return undefined;
  const target = targetOf(scoped, refines);
  if (target.kind === "built-in")
    throw invalidPackage(scoped.space.name, `${refines} cannot be refined`);
  return target.instance;
}

const open: ReadonlySet<string> = new Set();

export function effectiveRecord(
  scoped: Scoped,
  visiting: ReadonlySet<string> = open,
): EffectiveRecord {
  const { declaration, space } = scoped;
  const parent = parentOf(scoped);
  const inherited =
    parent === undefined ? undefined : recordOf(parent, visiting);
  if (declaration.properties === undefined && inherited === undefined)
    throw invalidPackage(space.name, "a refined declaration is not a record");
  const { title, body, show, list } = declaration;
  const additional = declaration.additionalProperties;
  return {
    properties: new Map([
      ...(inherited?.properties ?? []),
      ...Object.entries(declaration.properties ?? {}).map(
        ([name, property]) => [name, within(scoped, property)] as const,
      ),
    ]),
    additional:
      additional === undefined ? undefined : within(scoped, additional),
    presentation: {
      ...inherited?.presentation,
      ...(title === undefined ? {} : { title }),
      ...(body === undefined ? {} : { body }),
      ...(show === undefined ? {} : { show }),
      ...(list === undefined ? {} : { list }),
    },
  };
}

// Follows aliases to the record a name finally denotes.
function recordOf(
  instance: Instance,
  visiting: ReadonlySet<string>,
): EffectiveRecord {
  const { name, scoped } = instance;
  if (visiting.has(name))
    throw invalidPackage(scoped.space.name, `${name} refines itself`);
  const next = new Set([...visiting, name]);
  const { type } = scoped.declaration;
  if (type === undefined) return effectiveRecord(scoped, next);
  const target = targetOf(scoped, type);
  if (target.kind === "built-in")
    throw invalidPackage(scoped.space.name, `${name} is not a record`);
  return recordOf(target.instance, next);
}

// The bead type a Core representation is of. Its body position names a type
// parameter, and a bead type bound there stands for the state a read serves.
export function representedType(source: Scoped): Instance | undefined {
  const scoped = dereference(source);
  const { type } = scoped.declaration;
  if (source === scoped || source.space.authority !== CORE) return undefined;
  const target = type === undefined ? undefined : targetOf(scoped, type);
  return target?.kind === "instance" && target.instance.member.kind === "type" ?
      target.instance
    : undefined;
}

// The concrete types whose resources are of a bead type, itself included, over
// every installed package. The root has them all, so its representation is
// open and lists none.
export function concreteTypesOf({ member }: Instance): ReadonlyArray<Instance> {
  if (member.space.authority === MODEL && member.path === modelMember.bead)
    return [];
  const descends = (instance: Instance): boolean => {
    const { space, path } = instance.member;
    if (space === member.space && path === member.path) return true;
    const parent = parentOf(instance.scoped);
    return parent !== undefined && descends(parent);
  };
  return [...member.space.installed.values()]
    .flatMap(({ members }) => [...members.values()])
    .flatMap((candidate) =>
      (
        candidate.kind === "type" &&
        candidate.declaration.abstract !== true &&
        descends(instantiate(candidate))
      ) ?
        [instantiate(candidate)]
      : [],
    );
}
