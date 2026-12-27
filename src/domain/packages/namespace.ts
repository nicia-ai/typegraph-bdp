import type { BeadSchema } from "../../contracts/model.ts";
import { ValidationError } from "../../errors.ts";
import type {
  BoundDistribution,
  Declaration,
  Module,
  OperationDeclaration,
} from "./distribution.ts";

// What each name in a package denotes, from any module of it.

export type Member = Readonly<{
  space: Namespace;
  // The package-relative path, slash-separated, and the modules enclosing it.
  path: string;
  module: ReadonlyArray<string>;
}> &
  (
    | Readonly<{ kind: "schema" | "type"; declaration: Declaration }>
    | Readonly<{ kind: "operation"; declaration: OperationDeclaration }>
  );
export type ValueMember = Extract<Member, { kind: "schema" | "type" }>;

export type Namespace = Readonly<{
  name: string;
  version: string;
  authority: string;
  members: ReadonlyMap<string, Member>;
  imports: ReadonlyMap<string, Namespace>;
  // Every package opened beside this one, itself and later ones included.
  installed: ReadonlyMap<string, Namespace>;
  // What each named schema of an installation stands for, by `schemaKey`.
  // Lowering a declaration adds the names it uses.
  schemas: Map<string, BeadSchema>;
}>;

export function invalidPackage(name: string, detail: string): ValidationError {
  return new ValidationError(`Package ${name}: ${detail}`);
}

// Indexes a package's members. Every import must already be open, at the exact
// version and authority it names.
export function openNamespace(
  distribution: BoundDistribution,
  shared: Pick<Namespace, "installed" | "schemas">,
): Namespace {
  const { installed, schemas } = shared;
  const name = distribution.package;
  const members = new Map<string, Member>();
  const imports = new Map(
    Object.entries(distribution.imports ?? {}).map(([alias, wanted]) => {
      const found = installed.get(wanted.authority);
      if (found?.version !== wanted.version)
        throw invalidPackage(
          name,
          `import ${alias} needs ${wanted.authority} at ${wanted.version}`,
        );
      return [alias, found] as const;
    }),
  );
  const space: Namespace = {
    name,
    version: distribution.version,
    authority: distribution.authority,
    members,
    imports,
    installed,
    schemas,
  };
  const add = (path: string, member: Member): void => {
    if (members.has(path))
      throw invalidPackage(name, `${path} is declared twice`);
    members.set(path, member);
  };
  const index = (source: Module, module: ReadonlyArray<string>): void => {
    const at = (local: string): string => [...module, local].join("/");
    for (const [local, declaration] of Object.entries(source.beadSchemas ?? {}))
      add(at(local), {
        space,
        path: at(local),
        module,
        kind: "schema",
        declaration,
      });
    for (const [local, declaration] of Object.entries(source.beadTypes ?? {}))
      add(at(local), {
        space,
        path: at(local),
        module,
        kind: "type",
        declaration,
      });
    for (const [local, declaration] of Object.entries(source.operations ?? {}))
      add(at(local), {
        space,
        path: at(local),
        module,
        kind: "operation",
        declaration,
      });
    for (const [local, child] of Object.entries(source.modules ?? {})) {
      if (members.has(at(local)))
        throw invalidPackage(name, `${at(local)} is a module and a member`);
      index(child, [...module, local]);
    }
  };
  index(distribution, []);
  if (members.size === 0) throw invalidPackage(name, "declares nothing");
  return space;
}

// Resolves a dotted name from a module outward, then through the import its
// first segment names. A qualifier that reads both ways is refused.
export function resolveName(
  from: Readonly<{ space: Namespace; module: ReadonlyArray<string> }>,
  name: string,
): Member | undefined {
  const { space, module } = from;
  const segments = name.split(".");
  let local: Member | undefined;
  for (let depth = module.length; depth >= 0 && local === undefined; depth--)
    local = space.members.get(
      [...module.slice(0, depth), ...segments].join("/"),
    );
  const [alias, ...rest] = segments;
  const imported =
    alias === undefined || rest.length === 0 ?
      undefined
    : space.imports.get(alias)?.members.get(rest.join("/"));
  if (local !== undefined && imported !== undefined)
    throw invalidPackage(space.name, `the name ${name} is ambiguous`);
  return local ?? imported;
}

export function valueMember(
  from: Readonly<{ space: Namespace; module: ReadonlyArray<string> }>,
  name: string,
): ValueMember {
  const found = resolveName(from, name);
  if (found === undefined)
    throw invalidPackage(from.space.name, `${name} is not declared`);
  if (found.kind === "operation")
    throw invalidPackage(
      from.space.name,
      `${name} is an operation, not a type`,
    );
  return found;
}
