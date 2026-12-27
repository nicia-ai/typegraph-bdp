// A read-only probe of a live BDP 0.2.3 (RC8.1.1) scope over HTTP. It writes
// nothing, so it is safe against any deployment. The shared conformance suite
// is the evidence; this checks a deployed scope agrees with it.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import pin from "../conformance/bdp-pin.json" with { type: "json" };
import { PROTOCOL_VERSION } from "../src/contracts.ts";

const JSON_TYPE = "application/json";
const JSONL_TYPE = "application/jsonl";
const MARKDOWN_TYPE = "text/markdown";
const PROBLEM_TYPE = "application/problem+json";

const object = (value) =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function representation(body, id) {
  assert.ok(object(body), "expected a representation");
  assert.ok(object(body.id) && body.id.id === id, "wrong local identity");
  assert.ok(
    typeof body.type === "string" && body.type.length > 0,
    "missing resource type",
  );
}

function success(reply, mediaType = JSON_TYPE) {
  assert.equal(
    reply.status,
    200,
    `expected HTTP 200, received ${reply.status}`,
  );
  assert.equal(reply.mediaType, mediaType);
  return reply.body;
}

function problem(reply, status, code) {
  assert.equal(reply.status, status, `expected HTTP ${status}`);
  assert.equal(reply.mediaType, PROBLEM_TYPE);
  const { body } = reply;
  assert.ok(object(body), "expected a Problem object");
  assert.equal(body.status, status, "Problem status differs from HTTP status");
  assert.equal(body.code, code);
  assert.equal(body.type, `tag:bdp.dev,2026:problem/${code}`);
  assert.equal(typeof body.title, "string", "missing Problem title");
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
    assert.equal(
      response.headers.get("Access-Control-Allow-Origin"),
      "*",
      "a reply without CORS access",
    );
    const text = await response.text();
    if (response.status === 304) {
      assert.equal(text, "", "a 304 carried a body");
      return { status: 304, etag: response.headers.get("ETag") };
    }
    const mediaType = response.headers
      .get("Content-Type")
      ?.split(";")[0]
      .trim();
    const parse = (json) => {
      try {
        return JSON.parse(json);
      } catch {
        throw new Error(`a ${mediaType} body is not JSON`);
      }
    };
    return {
      status: response.status,
      mediaType,
      body:
        mediaType === JSONL_TYPE ?
          text
            .split("\n")
            .filter((line) => line !== "")
            .map(parse)
        : mediaType === MARKDOWN_TYPE ? text
        : parse(text),
      etag: response.headers.get("ETag"),
      link: response.headers.get("Link"),
      allow: response.headers.get("Allow"),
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
  const asJson = { Accept: JSON_TYPE };

  await run("discovery", async () => {
    const descriptor = success(await request("", asJson));
    assert.equal(descriptor.version, PROTOCOL_VERSION);
    assert.equal(descriptor.links, undefined, "the descriptor holds links");
    const overview = success(
      await request("", { Accept: MARKDOWN_TYPE }),
      MARKDOWN_TYPE,
    );
    assert.ok(
      overview.startsWith("---\n"),
      "the overview does not begin with its front matter",
    );
    problem(
      await request("", { ...asJson, "BDP-Version": "0.0.0" }),
      406,
      "unsupported-version",
    );
  });

  let intrinsics;
  await run("capabilities", async () => {
    const capabilities = success(await request("-/capabilities", asJson));
    const { scope } = capabilities;
    assert.ok(Array.isArray(scope?.storageClasses), "missing storage classes");
    assert.ok(
      scope.revisionModel !== "versioned" || scope.idModel === "permanent",
      "versioned scopes require permanent IDs",
    );
    for (const required of ["show", "list", "types", "operations"])
      assert.ok(
        object(capabilities.intrinsics?.[required]),
        `missing intrinsics ${required}`,
      );
    intrinsics = capabilities.intrinsics;
  });

  await run("indexes", async () => {
    for (const [path, type] of [
      ["-/types", "BeadType"],
      ["-/operations", "Operation"],
    ]) {
      const members = success(await request(path, asJson));
      assert.ok(Array.isArray(members), `${path} is not an array`);
      assert.ok(
        members.every((member) => member.type === type),
        `${path} holds another type`,
      );
      problem(
        await request(path, { Accept: "text/csv" }),
        406,
        "not-acceptable",
      );
    }
  });

  await run("show", async () => {
    const path = fixturePath ?? "sys/packages/model/Bead";
    const reply = await request(path, asJson);
    representation(success(reply), decodeURIComponent(path));
    assert.ok(reply.link?.includes('rel="service"'), "no service link");
    assert.ok(reply.etag, "a representation without an ETag");
    const cached = await request(path, {
      ...asJson,
      "If-None-Match": reply.etag,
    });
    assert.equal(cached.status, 304);
    success(await request(path, { Accept: MARKDOWN_TYPE }), MARKDOWN_TYPE);
  });

  await run("refusals", async () => {
    problem(await request(missing, asJson), 404, "resource-not-found");
    problem(
      await request(`${missing}/-/undefined-probe-action`),
      404,
      "resource-not-found",
    );
    problem(
      await request("-/capabilities?unknown=1"),
      400,
      "invalid-parameter",
    );
    problem(
      await request("-/capabilities", { "BDP-Meta-Probe": "1" }),
      400,
      "invalid-parameter",
    );
  });

  await run("list", async () => {
    const first = success(await request("-/list?limit=1", asJson));
    assert.ok(Array.isArray(first) && first.length <= 1, "List ignored limit");
    const system = success(
      await request("-/list?limit=1&includeSystem=true", asJson),
    );
    assert.equal(system.length, 1, "List held no system resource");
    for (const query of ["limit=-1", "after=x", "pageSize=1"])
      problem(await request(`-/list?${query}`), 400, "invalid-parameter");
  });

  await run("pages", async () => {
    const page = success(
      await request("-/types?bdp-format=page&bdp-page-size=1"),
    );
    assert.ok(
      Array.isArray(page.items) && page.items.length === 1,
      "a page ignored its size",
    );
    const next = new URL(page.next, base);
    success(await request(next));
  });

  if (intrinsics?.revisions !== undefined && fixturePath !== undefined) {
    await run("revisions", async () => {
      const reply = await request(`${fixturePath}/-/revisions?limit=1`, asJson);
      const page = success(reply);
      assert.ok(
        Array.isArray(page) && page.length <= 1,
        "history ignored limit",
      );
      assert.ok(reply.cacheControl?.includes("no-store"), "a stored history");
    });
  } else {
    skip("revisions", "requires offered revisions and a readable fixture path");
  }

  if (intrinsics?.changes === undefined) {
    skip("changes", "requires an offered change log");
  } else {
    await run("changes", async () => {
      const events = success(await request("-/changes?limit=1"), JSONL_TYPE);
      assert.ok(events.length <= 1, "the change log ignored limit=1");
      for (const event of events)
        assert.ok(
          Number.isSafeInteger(event.ordinal) && event.ordinal > 0,
          "a change event needs a positive ordinal",
        );
      problem(await request("-/changes?after=1"), 400, "invalid-parameter");
      problem(
        await request("-/changes?epoch=bdp-core-probe&after=1"),
        410,
        "cursor-expired",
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
    `${JSON.stringify({ commit: pin.commit, observations }, null, 2)}\n`,
  );
  process.exitCode = observations.some(({ state }) => state === "fail") ? 1 : 0;
}
