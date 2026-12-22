import { createHash } from "node:crypto";

import { z } from "zod";

import type { LiveResource, Metadata } from "../contracts.ts";
import {
  createArgumentsSchema,
  deleteArgumentsSchema,
  updateArgumentsSchema,
} from "../contracts/calls.ts";
import { packageBodySchema } from "../contracts/model.ts";
import { canonicalJson, toJson, toJsonObject } from "../domain/json.ts";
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
import { typeKey } from "../domain/packages/relationships.ts";
import { ValidationError } from "../errors.ts";
import set1 from "../packages/set1.json" with { type: "json" };
import { parseWith } from "../parsing.ts";
import { err, ok } from "../result.ts";
import type {
  HostPackage,
  Implementation,
  TypeWrites,
} from "./implementation.ts";
import { count, graph, groupCount, list, query, search } from "./reads.ts";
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

// What a scope can do for its callers, which decides what it installs.
export type Offer = Readonly<{
  revisionModel: RevisionModel;
  // Which operations a caller can invoke. A scope of `none` serves its
  // intrinsic reads and no Call; one of `writes` adds the Core writes, and
  // nothing that has to read the whole scope.
  calls: "none" | "safe" | "writes" | "all";
  // Whether it keeps the reply each idempotency key earned.
  idempotency: boolean;
}>;

export const VERSIONED_OFFER: Offer = {
  revisionModel: "versioned",
  calls: "all",
  idempotency: true,
};

// Show, export and import keep their fixed HTTP routes.
const INTRINSICS: ReadonlySet<string> = new Set([
  coreMember.show,
  coreMember.export,
  coreMember.import,
]);
const READS_WHOLE: ReadonlySet<Offer["calls"]> = new Set(["safe", "all"]);
// The Core members each kind of scope leaves out. A Package whose member is
// left out is left out itself, since it would bind what nobody can read.
const WRITES: ReadonlyArray<string> = [...WRITE_ACTIONS, coreMember.import];
const WITHHELD: Readonly<Record<Offer["calls"], ReadonlyArray<string>>> = {
  none: [...WRITES, coreMember.list, coreMember.export],
  safe: WRITES,
  writes: [coreMember.import, coreMember.list, coreMember.export],
  all: [],
};

const WRITE_ARGUMENTS: Readonly<Record<WriteAction, z.ZodType>> = {
  create: createArgumentsSchema,
  update: updateArgumentsSchema,
  delete: deleteArgumentsSchema,
};

// A Call of a Core write dispatches by type, so its own implementation refuses
// arguments no write admits, such as `ifAbsent` without `upsert`, and hands
// the rest back to the engine.
const write = (action: WriteAction, limits?: Metadata): Implementation => ({
  ...(limits === undefined ? {} : { limits }),
  prepare: ({ arguments: args }) => {
    const admitted = parseWith(WRITE_ARGUMENTS[action], args);
    return admitted.ok ?
        ok((context) => context[action](args))
      : err({ code: "invalid-parameter", detail: admitted.error });
  },
});

type Operations = Readonly<Record<string, Implementation>>;

function coreOperations(revisionModel: RevisionModel): Operations {
  const ifRevision = revisionModel === "versioned";
  return {
    list,
    create: write("create"),
    update: write("update", { ifAbsent: true, ifRevision, precondition: true }),
    delete: write("delete", { ifRevision, precondition: true }),
  };
}
const STDLIB_OPERATIONS: Operations = {
  query,
  search,
  graph,
  count,
  groupCount,
};

// An unversioned scope pins no descriptor, nor what a Package imports.
function unpinned({ id, body, ...descriptor }: LiveResource): LiveResource {
  const definition = packageBodySchema.safeParse(body);
  return {
    ...descriptor,
    id: { id: id.id },
    body:
      definition.success ?
        toJsonObject({
          ...definition.data,
          imports: Object.fromEntries(
            Object.entries(definition.data.imports).map(([alias, pin]) => [
              alias,
              { id: pin.id },
            ]),
          ),
        })
      : body,
  };
}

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
    ({ id, body }) => body.safe !== true && !withheld.has(id),
  );
  if ((calls === "none" || calls === "safe") && unsafe !== undefined)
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
