import { randomUUID } from "node:crypto";

import { type Fault, LIMITS } from "../contracts.ts";
import type { ImportReport } from "../contracts/transfer.ts";
import { surveyed } from "../domain/data-transfer.ts";
import type { Catalog } from "../domain/packages/catalog.ts";
import type { PackageExtension } from "../domain/packages/extension.ts";
import { refinementProblem } from "../domain/packages/refinement.ts";
import { typeKey } from "../domain/packages/schemas.ts";
import { inWindow } from "../domain/sort.ts";
import type { HostPackage, TypeWrites } from "../engine/implementation.ts";
import { type Pass, planImport } from "../engine/import.ts";
import {
  bindAuthority,
  install,
  type Installation,
  type Offer,
  servedAt,
} from "../engine/installation.ts";
import {
  callEngineOf,
  type CallHooks,
  type CallTransaction,
  type Transact,
  type TransactionMode,
  withDescriptors,
} from "../engine/run-call.ts";
import { openWorkspace } from "../engine/workspace.ts";
import { ValidationError } from "../errors.ts";
import { replayLogOf } from "../replay-log.ts";
import { err, ok, requireDefined, type Result } from "../result.ts";
import type {
  BdpStore,
  ExportRequest,
  ExportSegment,
  ImportRequest,
} from "../store.ts";
import {
  type Exposure,
  exposureOf,
  keepsReplies,
  type PackageIdentity,
  packageOf,
  retirementOf,
} from "./graph-scope/package.ts";
import {
  type GraphStore,
  type GraphTransaction,
  isReplayTransaction,
} from "./graph-scope/port.ts";
import {
  type Layout,
  layoutOf,
  listWindow,
  readerOf,
  readRecord,
} from "./graph-scope/reader.ts";
import { idOf } from "./graph-scope/records.ts";
import { transactionsOf } from "./graph-scope/transactions.ts";
import { storeIn } from "./graph-scope/writer.ts";

export { replayIndexes, replayNodes } from "../graph.ts";

// Serves any TypeGraph graph as a BDP scope. A node or edge is the resource
// `{kind}/{key}`, read and written where the application keeps it, so the
// scope is unversioned: a graph offers no history of single records.

export type GraphScopeOptions = Readonly<{
  store: GraphStore;
  // How the graph's kinds are published as a package.
  package: PackageIdentity;
  // Whether callers can change the graph or only read it.
  access: "read" | "write";
  // Whether the store's database runs in this process, which decides how its
  // faults report.
  engine: "embedded" | "server";
  // Node and edge kinds to expose; all of them when absent.
  kinds?: ReadonlyArray<string>;
  // Further packages, whose operations run over the graph's resources.
  packages?: ReadonlyArray<HostPackage>;
  // Code that carries out the Core writes of the graph's own kinds.
  writes?: TypeWrites;
  // Rules the graph's schemas do not state, by kind.
  invariants?: PackageExtension["invariants"];
  // The time a Call runs at; the system clock when absent.
  clock?: () => Date;
}>;

export type GraphScope = BdpStore &
  Required<Pick<BdpStore, "list" | "call" | "export">>;

const capabilitiesOf = (access: GraphScopeOptions["access"]) => ({
  scope: {
    storageClasses: ["durable"],
    revisionModel: "unversioned",
    // A graph may delete a record and create another under its key.
    idModel: "reusable",
    provenance: false,
    adHoc: false,
  },
  intrinsics: {
    show: { expand: true },
    list: {},
    types: {},
    operations: {},
    export: { history: false, dataOnly: true },
    ...(access === "write" ?
      {
        import: {
          history: false,
          dataOnly: true,
          atomic: true,
          maxRecords: LIMITS.importRecords,
          maxBytes: LIMITS.importBodyBytes,
        },
      }
    : {}),
    call: {},
  },
});

export function createGraphScope(options: GraphScopeOptions): GraphScope {
  const { store, access, clock = () => new Date() } = options;
  const exposure = exposureOf(store.graph, options.kinds);
  const { installation, authority } = installGraph(options, exposure);
  const { catalog, descriptors } = installation;
  const layout = layoutOf(authority, exposure);
  const transact = transactionsOf(store, options.engine);
  const read = async <T>(
    run: (tx: GraphTransaction) => Promise<T>,
  ): Promise<T> =>
    (
      await transact("read_only", async (tx) => ({
        undo: false,
        value: await run(tx),
      }))
    ).value;
  const model = (tx: GraphTransaction): CallTransaction["model"] => ({
    revisionModel: "unversioned",
    adHoc: false,
    aliases: false,
    store: storeIn(tx, {
      layout,
      exposure,
      edgeKinds: Object.keys(store.graph.edges),
    }),
    prefixFor: ({ type, authority: named }) =>
      named === authority ? idOf(type, "") : undefined,
  });
  const scope = {
    installation,
    hooks: { clock, mint: randomUUID },
    transact: <T extends Readonly<{ undo: boolean }>>(
      mode: TransactionMode,
      run: (tx: CallTransaction) => Promise<T>,
    ) =>
      transact(mode, (tx) =>
        run({
          reader: readerOf(tx, layout),
          model: model(tx),
          ...(installation.idempotency && isReplayTransaction(tx) ?
            { replays: replayLogOf(tx) }
          : {}),
        }),
      ),
  };
  return {
    catalog,
    descriptors,
    capabilities: capabilitiesOf(access),
    async get({ id }) {
      const found =
        descriptors.find((item) => item.id.id === id) ??
        (await read((tx) => readRecord(tx, layout, id)));
      return found === undefined ?
          err({ code: "resource-not-found" })
        : ok(found);
    },
    async list({ at, includeSystem, ...window }) {
      // No moment of a graph can be read twice, so none was ever named.
      if (at !== undefined) return err({ code: "cursor-expired" });
      const found = await read((tx) => listWindow(tx, layout, window));
      return ok({
        items: inWindow(
          [...found, ...(includeSystem ? descriptors : [])],
          window,
        ),
      });
    },
    call: callEngineOf(scope),
    export: (request) => exportGraph({ read, layout, catalog }, request),
    ...(access === "write" ?
      { import: (request) => importInto({ ...scope, exposure }, request) }
    : {}),
  };
}

// Installs the graph's package and its host's. A kind the ontology derives from
// another refines it where its schema keeps the other's promises, which the
// installed schemas say.
function installGraph(
  options: GraphScopeOptions,
  exposure: Exposure,
): Readonly<{ installation: Installation; authority: string }> {
  const { store, access, packages = [], writes, invariants } = options;
  if (access === "read" && writes !== undefined)
    throw new ValidationError("A scope that only reads carries out no writes");
  const offer: Offer = {
    revisionModel: "unversioned",
    calls: access === "write" ? "all" : "safe",
    idempotency: access === "write" && keepsReplies(store.graph),
  };
  const publish = (refines: ReadonlyMap<string, string>) => {
    const distribution = bindAuthority(
      packageOf(options.package, { exposure, refines }),
    );
    const { authority } = distribution;
    const own: HostPackage = {
      distribution,
      operations: {},
      retiresWith: retirementOf(exposure),
      ...(writes === undefined ? {} : { writes }),
      ...(invariants === undefined ? {} : { invariants }),
    };
    return { own, authority };
  };
  const plain = publish(new Map());
  const refines = refinementsOf(exposure, {
    authority: plain.authority,
    catalog: install({ offer: SCHEMAS_ALONE, packages: [plain.own] }).catalog,
  });
  const { own, authority } = refines.size === 0 ? plain : publish(refines);
  const installation = install({ offer, packages: [own, ...packages] });
  const hosted = new Set(
    packages.map(({ distribution }) => bindAuthority(distribution).authority),
  );
  const homeless = [...installation.catalog.types.values()].find(
    ({ type, abstract }) => !abstract && hosted.has(type.authority),
  );
  if (homeless !== undefined)
    throw new ValidationError(
      `${homeless.id} has no kind in the graph to be kept in`,
    );
  return { installation, authority };
}

// What it takes to learn how the kinds' schemas are read.
const SCHEMAS_ALONE: Offer = {
  revisionModel: "unversioned",
  calls: "all",
  idempotency: false,
};

function refinementsOf(
  { nodes }: Exposure,
  input: Readonly<{ authority: string; catalog: Catalog }>,
): ReadonlyMap<string, string> {
  const { authority, catalog } = input;
  const schemaOf = (kind: string) =>
    requireDefined(catalog.types.get(typeKey({ authority, type: kind })), kind)
      .schema;
  return new Map(
    nodes.flatMap(({ kind, parent }) =>
      (
        parent === undefined ||
        refinementProblem(catalog.schemas, schemaOf(kind), schemaOf(parent)) !==
          undefined
      ) ?
        []
      : [[kind, parent] as const],
    ),
  );
}

// The whole graph as one read sees it. No cut outlives that read, so the file
// cannot be continued, and nothing here keeps history to add to it.
async function exportGraph(
  scope: Readonly<{
    read: <T>(run: (tx: GraphTransaction) => Promise<T>) => Promise<T>;
    layout: Layout;
    catalog: Catalog;
  }>,
  { mode, home, limit, after }: ExportRequest,
): Promise<Result<ExportSegment, Fault>> {
  if (mode === "history")
    return err({
      code: "capability-not-supported",
      detail: "This scope keeps no history to export",
    });
  if (limit !== undefined || after !== undefined)
    return err({
      code: "invalid-parameter",
      detail: "This scope exports one complete file, not segments",
    });
  const resources = await scope.read((tx) => readerOf(tx, scope.layout).live());
  const requirements =
    mode === "data-only" ?
      surveyed(scope.catalog, {
        records: resources,
        names: home === undefined ? [] : [home],
      })
    : ok(undefined);
  if (!requirements.ok) return requirements;
  async function* records() {
    yield resources;
    await Promise.resolve();
  }
  return ok({
    opening: {
      cursor: randomUUID(),
      ...(requirements.value === undefined ?
        {}
      : { requirements: requirements.value }),
    },
    records: records(),
    closing: () => ({ count: resources.length }),
  });
}

// Each pass is a transaction of its own, kept only if it is clean, so an import
// commits all of its accepted records or none. A node goes in before the edges
// that join it.
async function importInto(
  scope: Readonly<{
    installation: Installation;
    hooks: CallHooks;
    transact: Transact<CallTransaction>;
    exposure: Exposure;
  }>,
  request: ImportRequest,
): Promise<Result<ImportReport, Fault>> {
  const { hooks, transact, exposure } = scope;
  const installation = servedAt(scope.installation, request.home);
  const { clock, mint } = hooks;
  if (request.mode === "history")
    return err({
      code: "capability-not-supported",
      detail: "This scope keeps no history to restore",
    });
  const edges = new Set(exposure.edges.map(({ kind }) => kind));
  const planned = await planImport(
    {
      catalog: installation.catalog,
      rank: ({ type }) => (edges.has(type) ? 1 : 0),
      attempt: async (run) => {
        const { pass } = await transact("read_write", async (tx) => {
          const found: Pass = await run(
            openWorkspace({
              catalog: installation.catalog,
              facts: {
                at: clock().toISOString(),
                provenance: undefined,
                mint,
              },
              model: tx.model,
              reader: withDescriptors(tx.reader, installation),
            }),
          );
          return {
            pass: found,
            undo: request.dryRun || found.kind !== "clean",
          };
        });
        return pass;
      },
    },
    request,
  );
  return planned.ok ? ok(planned.value.report) : planned;
}
