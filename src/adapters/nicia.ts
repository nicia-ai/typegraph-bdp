import { randomUUID } from "node:crypto";

import type { Fault } from "../contracts.ts";
import { compareCodePoints } from "../domain/compare.ts";
import { operationId } from "../domain/packages/descriptors.ts";
import { inWindow } from "../domain/sort.ts";
import { contractOf, fingerprintOf } from "../engine/call.ts";
import { install, type Installation } from "../engine/installation.ts";
import {
  callEngineOf,
  type CallTransaction,
  type Transact,
  type TransactionMode,
} from "../engine/run-call.ts";
import { AppError } from "../errors.ts";
import { err, ok, type Result } from "../result.ts";
import type { BdpStore, CallEngine } from "../store.ts";
import {
  type BrainClient,
  type BrainOptions,
  openBrain,
} from "./nicia/client.ts";
import { niciaPackage } from "./nicia/package.ts";
import { type Proposals, proposalsOf } from "./nicia/proposals.ts";
import {
  RecordMovedError,
  type Records,
  recordsOf,
  recordWriterOf,
  RESULT_MAXIMUM,
  type Served,
} from "./nicia/records.ts";
import { claimKey, type ReplyLog, savedReplies } from "./nicia/replies.ts";
import { PROPOSALS } from "./nicia/types.ts";

// Serves one Nicia Brain as a BDP scope, over the Brain's public API alone. A
// record is a resource, unversioned because the API serves no revision of one.
// The Brain's policy decides every write: what it admits is made, and what it
// would hold for review is refused and has to be proposed.

export type NiciaOptions = BrainOptions &
  Readonly<{
    // Keeps the reply each idempotency key earned. Without one a key is refused.
    replies?: ReplyLog;
    clock?: () => Date;
  }>;

const CAPABILITIES = {
  scope: {
    storageClasses: ["durable"],
    revisionModel: "unversioned",
    idModel: "reusable",
    provenance: false,
    adHoc: false,
  },
  intrinsics: {
    show: { expand: true },
    list: { maxResultSize: RESULT_MAXIMUM },
    types: {},
    operations: {},
    call: {},
  },
} as const;

// How often a write is tried again over a record that keeps changing.
const WRITE_ATTEMPTS = 4;

type Scope = Readonly<{
  client: BrainClient;
  records: Records;
  proposals: Proposals;
  installation: Installation;
  clock: () => Date;
  replies: ReplyLog | undefined;
}>;

export async function openNiciaStore(
  options: NiciaOptions,
): Promise<BdpStore & Required<Pick<BdpStore, "list" | "call">>> {
  const { replies, clock = () => new Date(), ...brain } = options;
  const client = await openBrain(brain);
  const records = recordsOf(client);
  const proposals = proposalsOf(client);
  const installation = install({
    offer: {
      revisionModel: "unversioned",
      calls: "writes",
      idempotency: replies !== undefined,
    },
    packages: [niciaPackage(proposals)],
  });
  const { catalog, descriptors } = installation;
  const scope = { client, records, proposals, installation, clock, replies };
  return {
    catalog,
    descriptors,
    capabilities: CAPABILITIES,
    async get({ id }) {
      const found =
        descriptors.find((item) => item.id.id === id) ??
        (await proposals.find(id)) ??
        (await records.find(id))?.resource;
      return found === undefined ?
          err({ code: "resource-not-found" })
        : ok(found);
    },
    list: async ({ at, includeSystem, limit, ...bounds }) => {
      // No moment of a Brain can be read twice, so none was ever named.
      if (at !== undefined) return err({ code: "cursor-expired" });
      // One match past the maximum says that there are more.
      const window = { ...bounds, limit: limit ?? RESULT_MAXIMUM + 1 };
      const found = await records.within(window);
      const last = found.at(-1)?.id.id;
      // Enough records before the proposals leave none of them wanted.
      const reachesProposals =
        found.length < window.limit ||
        last === undefined ||
        compareCodePoints(last, PROPOSALS) > 0;
      const items = inWindow(
        [
          ...found,
          ...(reachesProposals ? await proposals.waiting() : []),
          ...(includeSystem ? descriptors : []),
        ],
        window,
      );
      return items.length > RESULT_MAXIMUM ?
          err({
            code: "limit-exceeded",
            detail: `More than ${RESULT_MAXIMUM} resources match. Read them in windows with orderById, afterId and limit`,
          })
        : ok({ items });
    },
    call: callsOf(scope),
  };
}

const hooksOf = ({ clock }: Scope) => ({ clock, mint: randomUUID });

function callsOf(scope: Scope): CallEngine {
  const { installation, replies, clock } = scope;
  const engine = callEngineOf({
    installation,
    hooks: hooksOf(scope),
    transact: transactOf(scope, {
      members: replies === undefined ? {} : { replays: savedReplies(replies) },
      writing: () => undefined,
    }),
  });
  return {
    ...engine,
    async call(input) {
      const { idempotencyKey: key } = input.request;
      const operation = installation.catalog.operations.get(input.operation);
      if (replies === undefined || key === undefined || operation === undefined)
        return engine.call(input);
      const claim = claimKey(replies, {
        key,
        fingerprint: fingerprintOf(input),
        contract: contractOf(operation),
        now: clock().getTime(),
      });
      // A decision's one request is its effect.
      const progress = { written: DECISIONS.has(input.operation) };
      try {
        return await callEngineOf({
          installation,
          hooks: hooksOf(scope),
          transact: transactOf(scope, {
            members: claim.members,
            writing: () => {
              progress.written = true;
            },
          }),
        }).call(input);
      } catch (cause) {
        await claim.abandon(progress);
        throw cause;
      }
    },
  };
}

const DECISIONS: ReadonlySet<string> = new Set(
  ["approve", "reject", "apply"].map((member) => operationId("nicia", member)),
);

// A Call's reads and its one write. Nicia commits that write on its own and
// only where the record is still as it was read, so a Call that lost a race
// has written nothing and runs again over what the winner left.
function transactOf(
  { client, records, proposals }: Scope,
  call: Readonly<{
    members: Pick<CallTransaction, "replays" | "admit">;
    // Told before a request that may write.
    writing: () => void;
  }>,
): Transact<CallTransaction> {
  const attempt = (turn: "final" | "again"): CallTransaction => {
    const read = new Map<string, Served>();
    const writer = recordWriterOf(client, {
      records,
      priorOf: (id) => read.get(id),
    });
    const settled = async <T>(
      write: () => Promise<Result<T, Fault>>,
    ): Promise<Result<T, Fault>> => {
      call.writing();
      try {
        return await write();
      } catch (cause) {
        if (turn === "again" || !(cause instanceof RecordMovedError))
          throw cause;
        return err({ code: "temporarily-unavailable", detail: cause.detail });
      }
    };
    return {
      ...call.members,
      reader: {
        head: async (id) => {
          const served = await records.find(id);
          if (served === undefined) return proposals.find(id);
          read.set(id, served);
          return served.resource;
        },
        // Links between records are plain IDs here, which BDP does not manage.
        referrers: () => Promise.resolve([]),
        live: unreachable,
        origins: unreachable,
      },
      model: {
        revisionModel: "unversioned",
        adHoc: false,
        aliases: false,
        store: (resource) => settled(() => writer.store(resource)),
        propose: async (resource) => {
          const held = await settled(() => writer.hold(resource));
          return held.ok ? ok({ id: `${PROPOSALS}${held.value}` }) : held;
        },
      },
    };
  };
  return async <T>(
    _mode: TransactionMode,
    run: (tx: CallTransaction) => Promise<T>,
  ): Promise<T> => {
    for (let left = WRITE_ATTEMPTS - 1; left > 0; left -= 1)
      try {
        return await run(attempt("again"));
      } catch (cause) {
        if (!(cause instanceof RecordMovedError)) throw cause;
      }
    return run(attempt("final"));
  };
}

// Nothing installed here computes a property, manages a link or reads the
// whole scope, which are what would ask for every record.
const unreachable = (): never => {
  throw new AppError("internal", "A Brain is never read whole");
};
