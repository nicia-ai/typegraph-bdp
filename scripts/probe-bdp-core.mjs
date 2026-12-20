import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import pin from "../conformance/bdp-pin.json" with { type: "json" };

const descriptorFields = ["version", "revision", "scope", "base", "links"];
const resourceFields = [
  "id",
  "type",
  "body",
  "authority",
  "metadata",
  "provenance",
  "createdAt",
  "storageClass",
  "retired",
];

function object(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function closed(value, required, allowed) {
  assert.ok(object(value), "expected an object");
  assert.ok(
    required.every((key) => Object.hasOwn(value, key)),
    "required members missing",
  );
  assert.ok(
    Object.keys(value).every((key) => allowed.includes(key)),
    "unexpected members",
  );
}

function representation(body, id) {
  closed(body, ["id", "type", "body"], resourceFields);
  closed(body.id, ["id"], ["id", "scope", "rev"]);
  assert.ok(body.id.id === id, "wrong local identity");
  assert.ok(
    typeof body.type === "string" && body.type.length > 0,
    "missing resource type",
  );
}

function success(reply) {
  assert.ok(
    reply.status === 200,
    `expected HTTP 200, received ${reply.status}`,
  );
  assert.ok(
    reply.mediaType === "application/json",
    "expected a JSON success value",
  );
  return reply.body;
}

function problem(reply, status, code) {
  assert.ok(
    reply.status === status,
    `expected HTTP ${status}, received ${reply.status}`,
  );
  assert.ok(
    reply.mediaType === "application/problem+json",
    "expected a Problem media type",
  );
  const { body } = reply;
  assert.ok(object(body), "expected a Problem object");
  assert.ok(body.status === status, "Problem status differs from HTTP status");
  assert.ok(body.code === code, `expected Problem code ${code}`);
  assert.ok(
    body.type === `tag:bdp.dev,2026:problem/${code}`,
    "wrong Problem type URI",
  );
  assert.ok(typeof body.title === "string", "missing Problem title");
  assert.ok(
    ["never", "after-state-change", "after-delay"].includes(body.retry),
    "invalid Problem retry",
  );
}

// An intrinsic's rev is a validator, not a revision. Core names no status for
// a read that pins one or pages its history (bdp#695), so a portable check
// takes a refusal, or the current representation for a pinned read.
function refusedOrCurrent(reply, current) {
  if (reply.status === 200 && current !== undefined) {
    assert.deepEqual(success(reply), current);
    return;
  }
  assert.ok(
    reply.status >= 400 && reply.status < 500,
    `expected a refusal or the current representation, received ${reply.status}`,
  );
  assert.ok(
    reply.mediaType === "application/problem+json",
    "expected a Problem media type",
  );
}

function page(body) {
  closed(body, ["items"], ["items", "cursor"]);
  assert.ok(Array.isArray(body.items), "Page.items must be an array");
  assert.ok(body.items.length <= 1, "Page ignored limit=1");
  assert.ok(
    body.cursor === undefined ||
      (typeof body.cursor === "string" && body.cursor.length > 0),
    "a page cursor must be a nonempty string",
  );
}

// The `service-desc` target a `Link` header names, if any.
function serviceDescription(link) {
  const match = /<([^>]+)>\s*;[^,]*rel="?service-desc"?/u.exec(link ?? "");
  return match?.[1];
}

export async function probeBdpCore({
  baseUrl,
  token,
  fixturePath,
  transport = fetch,
}) {
  const base = new URL(baseUrl);
  assert.ok(
    ["http:", "https:"].includes(base.protocol),
    "scope must be an HTTP(S) URL",
  );
  assert.ok(
    !base.username && !base.password && !base.search && !base.hash,
    "scope URL may not contain credentials, query, or fragment",
  );
  base.pathname = base.pathname.replace(/\/*$/, "/");
  const missing = `bdp-core-probe-${randomUUID()}`;
  const report = [];
  const request = async (path, extra = {}) => {
    const url = new URL(path, base);
    assert.ok(
      url.origin === base.origin && url.pathname.startsWith(base.pathname),
      "request leaves scope",
    );
    const headers =
      token === undefined ? extra : (
        { ...extra, Authorization: `Bearer ${token}` }
      );
    const response = await transport(url, {
      method: "GET",
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(10000),
    });
    assert.ok(
      response.headers.get("BDP-Cause")?.trim(),
      "missing BDP-Cause on a reply",
    );
    assert.ok(
      !response.headers.has("BDP-Transaction"),
      "a safe read declared a commit",
    );
    if (response.status === 304) {
      assert.equal(await response.text(), "", "a 304 carried a body");
      return { status: response.status, etag: response.headers.get("ETag") };
    }
    const mediaType = response.headers
      .get("Content-Type")
      ?.split(";")[0]
      .trim();
    assert.ok(
      [
        "application/json",
        "application/jsonl",
        "application/problem+json",
      ].includes(mediaType),
      "unexpected media type",
    );
    const text = await response.text();
    const parse = (json) => {
      try {
        return JSON.parse(json);
      } catch {
        throw new Error("response body is not JSON");
      }
    };
    return {
      status: response.status,
      mediaType,
      body:
        mediaType === "application/jsonl" ?
          text
            .split("\n")
            .filter((line) => line !== "")
            .map(parse)
        : parse(text),
      etag: response.headers.get("ETag"),
      link: response.headers.get("Link"),
      cacheControl: response.headers.get("Cache-Control"),
    };
  };
  const run = async (id, check) => {
    try {
      await check();
      report.push({ id, state: "pass" });
    } catch (error) {
      report.push({ id, state: "fail", reason: error.message });
    }
  };
  const skip = (id, reason) => report.push({ id, state: "not-run", reason });

  await run("discovery", async () => {
    const root = await request("");
    const descriptor = success(root);
    closed(descriptor, ["version", "links"], descriptorFields);
    assert.ok(
      descriptor.version === pin.served.version,
      "wrong protocol version",
    );
    closed(descriptor.links, [], ["serviceMeta", "serviceDoc", "changes"]);
    // OpenAPI is optional, and only the Link header advertises it.
    const described = serviceDescription(root.link);
    if (described === undefined) return;
    const catalog = success(await request(described));
    assert.ok(
      catalog.info?.version === pin.served.version,
      "wrong catalog version",
    );
    assert.ok(
      catalog.paths?.["/{id}"]?.get?.operationId === "show",
      "missing Core show in catalog",
    );
  });

  let capabilities;
  await run("capabilities", async () => {
    const cap = success(await request("sys/capabilities"));
    representation(cap, "sys/capabilities");
    assert.ok(object(cap.body?.core), "missing core capabilities");
    assert.ok(
      typeof cap.body.core.show?.selector === "boolean",
      "missing show capabilities",
    );
    const { scope } = cap.body;
    assert.ok(Array.isArray(scope?.storageClasses), "missing storage classes");
    assert.ok(
      ["versioned", "unversioned"].includes(scope.revisionModel),
      "invalid revision model",
    );
    assert.ok(
      ["permanent", "reusable"].includes(scope.idModel),
      "invalid id model",
    );
    assert.ok(
      scope.revisionModel !== "versioned" || scope.idModel === "permanent",
      "versioned scopes require permanent ids",
    );
    capabilities = cap.body.core;
  });

  await run("point-read", async () => {
    const path = fixturePath ?? "sys/capabilities";
    const reply = await request(path);
    const body = success(reply);
    representation(body, decodeURIComponent(path));
    if (typeof body.id.rev === "string") {
      assert.ok(
        reply.etag === `"${body.id.rev}"`,
        "point-read ETag must be the quoted revision",
      );
      const cached = await request(path, { "If-None-Match": reply.etag });
      assert.equal(cached.status, 304);
      assert.equal(cached.etag, reply.etag);
    }
  });
  await run("accept-weights", async () => {
    const path = fixturePath ?? "sys/capabilities";
    const headers = { Accept: "application/json, text/event-stream;q=0" };
    representation(
      success(await request(path, headers)),
      decodeURIComponent(path),
    );
    if (capabilities?.enumerate !== undefined)
      page(success(await request("-/enumerate?limit=1", headers)));
  });
  async function inventoryItem(id) {
    const where = encodeURIComponent(
      JSON.stringify([
        { kind: "compare", field: ["id", "id"], op: "eq", value: id },
      ]),
    );
    const result = success(await request(`-/enumerate?where=${where}&limit=1`));
    page(result);
    assert.equal(
      result.items.length,
      1,
      "missing intrinsic resource in inventory",
    );
    representation(result.items[0], id);
    return result.items[0];
  }
  if (capabilities?.enumerate?.conditions?.includes("compare")) {
    await run("intrinsic-inventory", async () => {
      const listed = await inventoryItem("sys/capabilities");
      assert.deepEqual(listed, success(await request("sys/capabilities")));
      if (listed.id.rev !== undefined)
        refusedOrCurrent(
          await request(
            "sys/capabilities?revision=" + encodeURIComponent(listed.id.rev),
          ),
          listed,
        );
      if (capabilities.revisions !== undefined)
        refusedOrCurrent(await request("sys/capabilities/-/revisions"));
    });
  } else {
    skip("intrinsic-inventory", "requires Enumerate with compare filters");
  }

  await run("context-floor", async () => {
    const frameBytes = Buffer.byteLength(JSON.stringify({ padding: "" }));
    const context = JSON.stringify({ padding: "x".repeat(4096 - frameBytes) });
    const body = success(
      await request("sys/capabilities", { "BDP-Metadata": context }),
    );
    representation(body, "sys/capabilities");
  });
  await run("missing", async () => {
    problem(await request(missing), 404, "resource-not-found");
  });
  await run("unknown-action", async () => {
    problem(
      await request(`${missing}/-/undefined-probe-action`),
      404,
      "resource-not-found",
    );
  });

  // A page read continues at its own URL, and refuses a nonpositive limit.
  const paged = async (path) => {
    const first = await request(`${path}?limit=1`);
    page(success(first));
    assert.ok(
      first.cacheControl?.toLowerCase().includes("no-store"),
      "a page must not be stored",
    );
    if (first.body.cursor !== undefined)
      page(
        success(
          await request(
            `${path}?limit=1&after=${encodeURIComponent(first.body.cursor)}`,
          ),
        ),
      );
    for (const limit of ["0", "-1"])
      problem(
        await request(`${path}?limit=${limit}`),
        400,
        "invalid-parameter",
      );
  };
  if (capabilities === undefined) {
    skip("enumerate-pages", "capability admission failed");
  } else if (capabilities.enumerate === undefined) {
    await run("unoffered-enumerate", async () => {
      problem(await request("-/enumerate"), 405, "capability-not-supported");
    });
  } else {
    await run("enumerate-pages", () => paged("-/enumerate"));
  }
  if (capabilities?.revisions !== undefined && fixturePath !== undefined) {
    await run("history-pages", () => paged(`${fixturePath}/-/revisions`));
  } else {
    skip(
      "history-pages",
      "requires advertised revisions and a readable fixture path",
    );
  }
  if (capabilities?.changes === undefined) {
    skip("changes", "requires advertised changes");
  } else {
    await run("changes", async () => {
      const reply = await request("-/changes?limit=1");
      assert.equal(reply.status, 200);
      assert.equal(reply.mediaType, "application/jsonl");
      assert.ok(reply.body.length <= 1, "the change log ignored limit=1");
      for (const event of reply.body)
        assert.ok(
          Number.isSafeInteger(event.ordinal) && event.ordinal > 0,
          "a change event needs a positive ordinal",
        );
      problem(await request("-/changes?limit=0"), 400, "invalid-parameter");
      problem(
        await request("-/changes", { Accept: "text/plain" }),
        406,
        "not-acceptable",
      );
    });
  }
  return report;
}

if (
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const [, , baseUrl, fixturePath] = process.argv;
  assert.ok(
    baseUrl !== undefined && process.argv.length <= 4,
    "usage: node scripts/probe-bdp-core.mjs <scope URL> [known local fixture path]",
  );
  const observations = await probeBdpCore({
    baseUrl,
    fixturePath,
    token: process.env.BDP_PROBE_TOKEN,
  });
  process.stdout.write(
    `${JSON.stringify({ commit: pin.served.commit, observations }, null, 2)}\n`,
  );
  process.exitCode = observations.some(({ state }) => state === "fail") ? 1 : 0;
}
