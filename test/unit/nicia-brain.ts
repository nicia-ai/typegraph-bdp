import { randomUUID } from "node:crypto";

import { z } from "zod";

import { type JsonValue, metadataSchema } from "../../src/contracts.ts";
import { compareCodePoints } from "../../src/domain/compare.ts";
import { toJson } from "../../src/domain/json.ts";
import { parseJsonWith } from "../../src/parsing.ts";
import { requireDefined } from "../../src/result.ts";
import {
  brainKey,
  identityReply,
  options,
  timestamp,
} from "./nicia-fixture.ts";

// A Brain that keeps state, answering the public API as docs/nicia-integration.md
// describes it: conditional record writes, a policy that admits, holds or
// rejects each one, and a review that approves, rejects and publishes.

type Verdict = "admit" | "review" | "reject";
type Stored = Readonly<{
  token: string;
  kind: string;
  label?: string;
  fields: Readonly<Record<string, JsonValue>>;
  links: Readonly<Record<string, JsonValue>>;
}>;
type Change = {
  readonly id: string;
  readonly record: string;
  readonly base: string | undefined;
  readonly after: Stored | undefined;
  decision: "pending" | "approved" | "rejected";
  application: "not_applied" | "applied" | "cancelled";
};
type Seen = Readonly<{
  method: string;
  path: string;
  query: Readonly<Record<string, string>>;
  headers: Headers;
  body: JsonValue | undefined;
}>;

export type FakeBrain = Readonly<{
  fetch: typeof globalThis.fetch;
  seen: Seen[];
  records: Map<string, Stored>;
  changes: Map<string, Change>;
  put: (id: string, record: Partial<Stored>) => void;
}>;

const PREFIX = "/v1/brains/tenant%3Aacme";
const writeBody = z.strictObject({
  kind: z.string().optional(),
  label: z.string().optional(),
  fields: metadataSchema.optional(),
  links: metadataSchema.optional(),
});
const queryBody = z.strictObject({
  include: z.tuple([z.literal("body")]),
  after: z
    .string()
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u)
    .optional(),
  limit: z.int().min(1).max(100),
});

const answer = (data: unknown): Response => Response.json({ data });
const refuse = (status: number, message: string, reason?: string): Response =>
  Response.json(
    {
      error: {
        kind: "refused",
        message,
        ...(reason === undefined ? {} : { details: { reason } }),
      },
    },
    { status },
  );

export function fakeBrain(
  input: Readonly<{
    policy?: (id: string) => Verdict;
    capabilities?: ReadonlyArray<"review">;
    // Runs before each request is answered. A response it gives stands in.
    before?: (seen: Seen, brain: FakeBrain) => Response | undefined;
    // Runs once a write was applied, before anyone is told.
    applied?: (id: string, brain: FakeBrain) => void;
    // An API that does not know the `review` option.
    review?: "honored" | "ignored";
  }> = {},
): FakeBrain {
  const {
    policy = () => "admit",
    capabilities = [],
    review: option = "honored",
  } = input;
  const records: FakeBrain["records"] = new Map();
  const changes: FakeBrain["changes"] = new Map();
  let receipts = 0;
  const context = () => ({
    receipt: `read-${String((receipts += 1))}`,
    staged: changes.size,
    warnings: [],
  });
  const wire = (id: string, { token, ...rest }: Stored) => ({
    id,
    ...rest,
    undeclared: [],
    token,
    updatedAt: timestamp,
  });
  const put: FakeBrain["put"] = (id, record) => {
    records.set(id, {
      kind: "rule",
      fields: {},
      links: {},
      ...record,
      token: randomUUID(),
    });
  };
  const land = (id: string, after: Stored | undefined): void => {
    if (after === undefined) records.delete(id);
    else put(id, after);
  };

  function write({ method, query, headers, body }: Seen, id: string): Response {
    const current = records.get(id);
    const match = headers.get("if-match");
    if (headers.get("if-none-match") === "*" && current !== undefined)
      return refuse(409, `Record '${id}' exists.`, "record_exists");
    if (match !== null && match !== `"${current?.token ?? ""}"`)
      return refuse(409, `Record '${id}' has changed.`);
    if (match === null && headers.get("if-none-match") === null)
      return refuse(400, "The gateway sent an unconditional write");
    const edit = method === "DELETE" ? undefined : writeBody.parse(body);
    if (edit !== undefined && Object.keys(edit).length === 0)
      return refuse(400, "There is nothing to write");
    if (edit?.kind === "undeclared")
      return refuse(400, "`undeclared` is no kind of this Brain's schema.");
    const kept = <T extends JsonValue>(values: Record<string, T>) =>
      Object.fromEntries(
        Object.entries(values).filter(
          ([, value]) =>
            value !== null && !(Array.isArray(value) && value.length === 0),
        ),
      );
    const label = edit?.label ?? current?.label;
    const after: Stored | undefined =
      edit === undefined ? undefined : (
        {
          token: "",
          kind: edit.kind ?? current?.kind ?? "note",
          ...(label === undefined ? {} : { label }),
          fields: kept({ ...current?.fields, ...edit.fields }),
          links: kept({ ...current?.links, ...edit.links }),
        }
      );
    const asked = option === "honored" ? query["review"] : undefined;
    const verdict = policy(id);
    if (verdict === "reject")
      return answer({ change: { status: "rejected", reason: "Not allowed" } });
    if (verdict === "review" && asked === "refuse")
      return refuse(409, "This write needs review.", "review_required");
    if (verdict === "review" || asked === "required") {
      const change: Change = {
        id: randomUUID(),
        record: id,
        base: current?.token,
        after,
        decision: "pending",
        application: "not_applied",
      };
      changes.set(change.id, change);
      return answer({ change: { id: change.id, status: "staged" } });
    }
    land(id, after);
    const token = records.get(id)?.token;
    input.applied?.(id, brain);
    return answer({
      record: { id, ...(token === undefined ? {} : { token }) },
      change: { id: randomUUID(), status: "applied" },
    });
  }

  const lifecycleOf = ({ id, decision, application }: Change) => ({
    changeId: id,
    decision,
    application,
    revision: `revision-of-${id}`,
  });
  function decide(change: Change, verb: string): Response {
    if (change.decision === "rejected" || change.application === "applied")
      return refuse(409, "This change is settled.");
    if (verb === "approve") change.decision = "approved";
    else if (verb === "reject") {
      change.decision = "rejected";
      change.application = "cancelled";
    } else {
      if (change.decision !== "approved")
        return refuse(409, "This change is not approved.");
      if (records.get(change.record)?.token !== change.base)
        return refuse(409, "The record has moved since this was proposed.");
      land(change.record, change.after);
      change.application = "applied";
    }
    return answer({ lifecycle: lifecycleOf(change) });
  }

  function review(seen: Seen): Response {
    const [, , id, , verb] = seen.path.split("/");
    if (!capabilities.includes("review"))
      return refuse(403, "This key may not review.");
    if (id === undefined)
      return answer({
        changes: [...changes.values()]
          .filter(({ application }) => application === "not_applied")
          .map((change) => ({ id: change.id, status: "staged" })),
      });
    const change = changes.get(id);
    if (change === undefined) return refuse(404, "No such change.");
    if (verb !== undefined) return decide(change, verb);
    const { base, after, record } = change;
    return answer({
      change: {
        id,
        status: "staged",
        records: [{ id: record, after: after?.fields ?? {}, base: base ?? "" }],
        consoleUrl: `https://app.example.test/changes/${id}`,
        createdAt: timestamp,
      },
      lifecycle: lifecycleOf(change),
      operations: [],
    });
  }

  function route(seen: Seen): Response {
    const { method, path } = seen;
    if (path === "") return identityReply();
    if (path === "/query") {
      const { after = "", limit } = queryBody.parse(seen.body);
      const rest = [...records]
        .filter(([id]) => compareCodePoints(id, after) > 0)
        .toSorted(([left], [right]) => compareCodePoints(left, right));
      const page = rest.slice(0, limit);
      return answer({
        records: page.map(([id, record]) => wire(id, record)),
        ...context(),
        ...(rest.length > limit ? { nextCursor: page.at(-1)?.[0] } : {}),
      });
    }
    if (path.startsWith("/changes")) return review(seen);
    const id = path.slice("/records/".length);
    if (method !== "GET") return write(seen, id);
    const record = records.get(id);
    return record === undefined ?
        refuse(404, "Record not found")
      : answer({ record: wire(id, record), ...context() });
  }

  const brain: FakeBrain = {
    seen: [],
    records,
    changes,
    put,
    fetch: (request, init) => {
      const url = new URL(request instanceof Request ? request.url : request);
      const headers = new Headers(init?.headers);
      const seen: Seen = {
        method: init?.method ?? "GET",
        path: url.pathname.slice(PREFIX.length),
        query: Object.fromEntries(url.searchParams),
        headers,
        body: typeof init?.body === "string" ? bodyJson(init.body) : undefined,
      };
      if (
        url.origin !== options.apiOrigin ||
        headers.get("authorization") !== `Bearer ${brainKey}`
      )
        return Promise.resolve(refuse(401, "Unknown key"));
      brain.seen.push(seen);
      return Promise.resolve(input.before?.(seen, brain) ?? route(seen));
    },
  };
  return brain;
}

function bodyJson(text: string): JsonValue {
  const parsed = parseJsonWith(text, metadataSchema);
  return requireDefined(
    parsed.ok ? toJson(parsed.value) : undefined,
    "The gateway sent no JSON object",
  );
}
