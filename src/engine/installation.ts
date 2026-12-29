import { createHash } from "node:crypto";

import { z } from "zod";

import type { JsonValue, LiveResource, Metadata } from "../contracts.ts";
import {
  createArgumentsSchema,
  deleteArgumentsSchema,
  updateArgumentsSchema,
} from "../contracts/calls.ts";
import type { Filter } from "../contracts/conditions.ts";
import {
  canonicalJson,
  isJsonObject,
  memberOf,
  toJson,
  withMembers,
} from "../domain/json.ts";
import { CORE, coreMember, STDLIB } from "../domain/packages/authorities.ts";
import {
  type BindingOf,
  type Catalog,
  installPackages,
} from "../domain/packages/catalog.ts";
import {
  operationId,
  SYSTEM_PACKAGES,
  WRITE_ACTIONS,
  type WriteAction,
} from "../domain/packages/descriptors.ts";
import {
  type BoundDistribution,
  boundDistributionSchema,
  type Distribution,
} from "../domain/packages/distribution.ts";
import { invalidPackage } from "../domain/packages/namespace.ts";
import { typeKey } from "../domain/packages/schemas.ts";
import { compileFilter } from "../domain/predicate.ts";
import { ValidationError } from "../errors.ts";
import documents from "../packages/documents.json" with { type: "json" };
import set1 from "../packages/set1.json" with { type: "json" };
import { parseWith } from "../parsing.ts";
import { err, ok, requireDefined } from "../result.ts";
import type {
  HostPackage,
  Implementation,
  TypeWrites,
} from "./implementation.ts";
import {
  count,
  graph,
  groupCount,
  list,
  query,
  search,
  show,
} from "./reads.ts";
import type { RevisionModel } from "./workspace.ts";

// What a scope installs: the packages of Set 1 it can carry out, then the
// host's own, each operation paired with its code.

const digest = (text: string): string =>
  createHash("sha256").update(text).digest("hex");

// Names a package that names no authority by what it defines, so a changed
// definition is never served under the authority of the old one.
export const bindAuthority = (
  distribution: Distribution,
): BoundDistribution => ({
  ...distribution,
  authority:
    distribution.authority ??
    `urn:bdp:definition:${digest(canonicalJson(toJson(distribution) ?? null))}:${distribution.package}`,
});

const SET1: ReadonlyArray<BoundDistribution> = z
  .array(boundDistributionSchema)
  .parse(set1);

// The document that defines each package of this repository, by name.
const DOCUMENTS: Readonly<Record<string, string>> = documents;

// What a scope can do for its callers, which decides what it installs.
export type Offer = Readonly<{
  revisionModel: RevisionModel;
  // Which operations a caller can invoke. A scope of `writes` takes the Core
  // writes, and nothing that has to read the whole scope.
  calls: "safe" | "writes" | "all";
  // Whether it keeps the reply each idempotency key earned.
  idempotency: boolean;
}>;

export const VERSIONED_OFFER: Offer = {
  revisionModel: "versioned",
  calls: "all",
  idempotency: true,
};

// The Core members with HTTP bindings of their own, so none is a Call's target.
// Invoke describes a Call to any other operation.
const INTRINSICS: ReadonlySet<string> = new Set([
  coreMember.types,
  coreMember.operations,
  coreMember.revisions,
  coreMember.changes,
  coreMember.invoke,
  coreMember.export,
  coreMember.import,
]);
const READS_WHOLE: ReadonlySet<Offer["calls"]> = new Set(["safe", "all"]);
// The Core members each kind of scope leaves out. A Package whose member is
// left out is left out itself, since it would bind what nobody can read.
// A scope that takes every Call installs Core whole, and its capabilities say
// which of the fixed bindings it offers.
const WRITES: ReadonlyArray<string> = [...WRITE_ACTIONS, coreMember.import];
const HISTORY: ReadonlyArray<string> = [
  coreMember.revisions,
  coreMember.changes,
];
const WITHHELD: Readonly<Record<Offer["calls"], ReadonlyArray<string>>> = {
  safe: [...WRITES, ...HISTORY],
  writes: [...HISTORY, coreMember.import, coreMember.list, coreMember.export],
  all: [],
};

type Guarded = Readonly<{ precondition?: Filter | undefined }>;
const WRITE_ARGUMENTS: Readonly<
  Record<WriteAction, z.ZodType<object & Guarded>>
> = {
  create: createArgumentsSchema,
  update: updateArgumentsSchema,
  delete: deleteArgumentsSchema,
};

// A Call of a Core write dispatches by type, so its own implementation refuses
// arguments no write admits, such as `ifAbsent` without `upsert` or a guard
// that is no predicate, and hands the rest back to the engine.
const write = (action: WriteAction, limits?: Metadata): Implementation => ({
  ...(limits === undefined ? {} : { limits }),
  prepare: ({ arguments: args, catalog }) => {
    const admitted = parseWith(WRITE_ARGUMENTS[action], args);
    if (!admitted.ok)
      return err({ code: "invalid-parameter", detail: admitted.error });
    const guard = compileFilter(catalog, admitted.value.precondition ?? []);
    return guard.ok ? ok((context) => context[action](args)) : guard;
  },
});

type Operations = Readonly<Record<string, Implementation>>;

function coreOperations(revisionModel: RevisionModel): Operations {
  const ifRevision = revisionModel === "versioned";
  return {
    show,
    list,
    create: write("create"),
    update: write("update", { ifAbsent: true, ifRevision, precondition: true }),
    delete: write("delete", {
      ifAffected: ifRevision,
      ifRevision,
      precondition: true,
    }),
  };
}
const STDLIB_OPERATIONS: Operations = {
  query,
  search,
  graph,
  count,
  groupCount,
};

const floating = (pin: JsonValue): JsonValue =>
  isJsonObject(pin) ? withMembers(pin, { rev: undefined }) : pin;

// An unversioned scope pins no descriptor, nor the document that defines one or
// what a Package imports.
function unpinned({ id, body, ...descriptor }: LiveResource): LiveResource {
  const imports = memberOf(body, "imports");
  const definition = memberOf(body, "definition");
  return {
    ...descriptor,
    id: { id: id.id },
    body:
      isJsonObject(body) ?
        withMembers(body, {
          ...(definition === undefined ?
            {}
          : { definition: floating(definition) }),
          ...(isJsonObject(imports) ?
            {
              imports: Object.fromEntries(
                Object.entries(imports).map(([alias, pin]) => [
                  alias,
                  floating(pin),
                ]),
              ),
            }
          : {}),
        })
      : body,
  };
}

// A package that comes without a document is defined by its declarations alone,
// written as one.
const documentOf = ({ distribution, document }: BoundPackage): string =>
  document ??
  `---\n${JSON.stringify(toJson(distribution), null, 2)}\n---\n\n# ${distribution.package}\n`;

export type Installation = Readonly<{
  catalog: Catalog;
  // The installed types, operations and packages as this scope serves them.
  descriptors: ReadonlyArray<LiveResource>;
  revisionModel: RevisionModel;
  idempotency: boolean;
  implementations: ReadonlyMap<string, Implementation>;
  // The writes hosts carry out, by the type they belong to.
  writes: ReadonlyMap<string, TypeWrites[string]>;
}>;

// An installation as the scope at one URL serves it.
export const servedAt = (
  installation: Installation,
  home: string | undefined,
): Installation =>
  home === undefined ? installation : (
    { ...installation, catalog: { ...installation.catalog, home } }
  );

type BoundPackage = HostPackage & Readonly<{ distribution: BoundDistribution }>;

function hostedWrites(
  packages: ReadonlyArray<BoundPackage>,
  { types }: Catalog,
): Installation["writes"] {
  return new Map(
    packages.flatMap(({ distribution, writes = {} }) =>
      Object.entries(writes).map(([type, actions]) => {
        const key = typeKey({ authority: distribution.authority, type });
        if (!types.has(key))
          throw invalidPackage(
            distribution.package,
            `${type} has writes but is no bead type`,
          );
        if (
          actions.delete !== undefined &&
          types.get(key)?.retiresWith.length !== 0
        )
          throw invalidPackage(
            distribution.package,
            `${type} retires with its target, which runs no hosted delete`,
          );
        return [key, actions] as const;
      }),
    ),
  );
}

// Leaves out what the scope does not offer. A host's operation has to fit: one
// that writes cannot be installed where nothing is written.
function offered(catalog: Catalog, { calls, revisionModel }: Offer) {
  const withheld = new Set(
    WITHHELD[calls].map((member) => operationId("core", member)),
  );
  const unsafe = [...catalog.operations.values()].find(
    ({ id, binding, body }) =>
      binding === "call" && body.safe !== true && !withheld.has(id),
  );
  if (calls === "safe" && unsafe !== undefined)
    throw new ValidationError(
      `${unsafe.id} writes, and this scope only serves reads`,
    );
  if (withheld.size > 0) withheld.add(`${SYSTEM_PACKAGES}/core`);
  const descriptors = catalog.descriptors.filter(
    ({ id }) => !withheld.has(id.id),
  );
  return {
    catalog: {
      ...catalog,
      operations: new Map(
        [...catalog.operations].filter(([id]) => !withheld.has(id)),
      ),
    },
    descriptors:
      revisionModel === "versioned" ? descriptors : descriptors.map(unpinned),
  };
}

export function install(
  input: Readonly<{ offer: Offer; packages?: ReadonlyArray<HostPackage> }>,
): Installation {
  const { offer } = input;
  const { revisionModel, idempotency } = offer;
  const packages = (input.packages ?? []).map((item): BoundPackage => ({
    ...item,
    distribution: bindAuthority(item.distribution),
  }));
  const operations = new Map<string, Operations>([
    [CORE, coreOperations(revisionModel)],
    [STDLIB, STDLIB_OPERATIONS],
    ...packages.map(
      ({ distribution, operations: hosted }) =>
        [distribution.authority, hosted] as const,
    ),
  ]);
  const implementationOf = (
    authority: string,
    member: string,
  ): Implementation | undefined => {
    const hosted = operations.get(authority);
    return hosted !== undefined && Object.hasOwn(hosted, member) ?
        hosted[member]
      : undefined;
  };
  const bindingOf: BindingOf = (authority, member) => {
    if (authority === CORE && INTRINSICS.has(member))
      return { kind: "intrinsic" };
    const implementation = implementationOf(authority, member);
    return implementation === undefined ? undefined : (
        { kind: "call", limits: implementation.limits }
      );
  };
  const distributions = [
    ...SET1.filter(
      ({ authority }) => READS_WHOLE.has(offer.calls) || authority !== STDLIB,
    ),
    ...packages.map(({ distribution }) => distribution),
  ];
  const { catalog, descriptors } = offered(
    installPackages({
      distributions,
      documents: new Map([
        ...SET1.map(
          ({ authority, package: name }) =>
            [authority, requireDefined(DOCUMENTS[name], name)] as const,
        ),
        ...packages.map(
          (item) => [item.distribution.authority, documentOf(item)] as const,
        ),
      ]),
      bindingOf,
      extensions: new Map(
        packages.map((item) => [item.distribution.authority, item] as const),
      ),
      idempotency,
      digest,
    }),
    offer,
  );
  return {
    catalog,
    descriptors,
    revisionModel,
    idempotency,
    writes: hostedWrites(packages, catalog),
    implementations: new Map(
      distributions.flatMap(({ authority, package: name }) =>
        Object.keys(operations.get(authority) ?? {}).flatMap((member) => {
          const implementation = implementationOf(authority, member);
          return implementation === undefined ?
              []
            : [[operationId(name, member), implementation] as const];
        }),
      ),
    ),
  };
}
