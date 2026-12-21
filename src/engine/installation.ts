import { createHash } from "node:crypto";

import { z } from "zod";

import type { LiveResource, Metadata } from "../contracts.ts";
import {
  createArgumentsSchema,
  deleteArgumentsSchema,
  updateArgumentsSchema,
} from "../contracts/calls.ts";
import { packageBodySchema } from "../contracts/model.ts";
import { toJsonObject } from "../domain/json.ts";
import {
  CORE,
  coreMember,
  modelMember,
  STDLIB,
} from "../domain/packages/authorities.ts";
import {
  type BindingOf,
  type Catalog,
  installPackages,
} from "../domain/packages/catalog.ts";
import {
  type Descriptor,
  operationId,
  sealDescriptor,
  SYSTEM_PACKAGES,
  type WriteAction,
} from "../domain/packages/descriptors.ts";
import {
  type Distribution,
  distributionSchema,
} from "../domain/packages/distribution.ts";
import { invalidPackage } from "../domain/packages/namespace.ts";
import { typeKey } from "../domain/packages/relationships.ts";
import set1 from "../packages/set1.json" with { type: "json" };
import { parseWith } from "../parsing.ts";
import { err, ok } from "../result.ts";
import type {
  HostPackage,
  Implementation,
  TypeWrites,
} from "./implementation.ts";
import { count, graph, groupCount, list, query, search } from "./reads.ts";

// What a versioned scope installs: the three packages of Set 1, then the
// host's own, each operation paired with the code that carries it out.

const SET1: ReadonlyArray<Distribution> = z
  .array(distributionSchema)
  .parse(set1);

// Show, export and import keep their fixed HTTP routes.
const INTRINSICS: ReadonlySet<string> = new Set([
  coreMember.show,
  coreMember.export,
  coreMember.import,
]);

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

const CORE_OPERATIONS: Readonly<Record<string, Implementation>> = {
  list,
  create: write("create"),
  update: write("update", {
    ifAbsent: true,
    ifRevision: true,
    precondition: true,
  }),
  delete: write("delete", { ifRevision: true, precondition: true }),
};
const STDLIB_OPERATIONS: Readonly<Record<string, Implementation>> = {
  query,
  search,
  graph,
  count,
  groupCount,
};

const sha256 = (text: string): string =>
  createHash("sha256").update(text).digest("hex");

const CAPABILITIES_ID = "sys/capabilities";

// What a scope without Call installs: Model and Core's types, Core's Show, and
// the host's own types. An unversioned scope pins none of them.
export type Reflection = Readonly<{
  catalog: Catalog;
  capabilities: LiveResource;
  descriptors: ReadonlyArray<LiveResource>;
}>;

const READ_ONLY_SET1 = SET1.filter(({ authority }) => authority !== STDLIB);

export function reflect(
  input: Readonly<{
    capabilities: object;
    packages?: ReadonlyArray<Distribution>;
  }>,
): Reflection {
  const { capabilities, packages = [] } = input;
  const catalog = installPackages({
    distributions: [...READ_ONLY_SET1, ...packages],
    bindingOf: () => ({ kind: "intrinsic" }),
    digest: sha256,
  });
  const show = operationId("core", coreMember.show);
  return {
    catalog,
    capabilities: unpinned(describeCapabilities(capabilities)),
    // Core's other operations are not offered, and a Package that binds a
    // withheld member is itself withheld.
    descriptors: catalog.descriptors
      .filter(
        ({ id, type }) =>
          id.id !== `${SYSTEM_PACKAGES}/core` &&
          (type !== modelMember.operation || id.id === show),
      )
      .map(unpinned),
  };
}

function unpinned({ id, body, ...descriptor }: Descriptor): LiveResource {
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

const describeCapabilities = (body: object): Descriptor =>
  sealDescriptor({
    id: CAPABILITIES_ID,
    type: coreMember.capabilities,
    authority: CORE,
    body,
    digest: sha256,
  });

export type Installation = Readonly<{
  catalog: Catalog;
  capabilities: Descriptor;
  implementations: ReadonlyMap<string, Implementation>;
  // The writes hosts carry out, by the type they belong to.
  writes: ReadonlyMap<string, TypeWrites[string]>;
}>;

function hostedWrites(
  packages: ReadonlyArray<HostPackage>,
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
        return [key, actions] as const;
      }),
    ),
  );
}

export function install(
  input: Readonly<{
    capabilities: object;
    packages?: ReadonlyArray<HostPackage>;
  }>,
): Installation {
  const { capabilities, packages = [] } = input;
  const operations = new Map<string, Readonly<Record<string, Implementation>>>([
    [CORE, CORE_OPERATIONS],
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
    ...SET1,
    ...packages.map(({ distribution }) => distribution),
  ];
  const catalog = installPackages({
    distributions,
    bindingOf,
    extensions: new Map(
      packages.map((item) => [item.distribution.authority, item] as const),
    ),
    digest: sha256,
  });
  return {
    catalog,
    capabilities: describeCapabilities(capabilities),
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
