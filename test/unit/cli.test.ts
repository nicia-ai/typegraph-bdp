import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const cli = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));
const baseUrl = "http://127.0.0.1:8787/smoke/";
const validToken = "cli-test-token-0123456789abcdefghijkl";
const nicia = {
  NICIA_API_ORIGIN: "https://nicia.example.test",
  NICIA_BRAIN: "disposable",
  NICIA_BRAIN_ID: "brain-fixture",
  NICIA_BRAIN_KEY: "nbk_fixture",
};
// Valid settings for each mode, which a test spoils one setting at a time.
const ownSettings: Readonly<Record<string, NodeJS.ProcessEnv>> = {
  sqlite: { BDP_SQLITE_PATH: "/tmp/typegraph-bdp-cli-test.db" },
  pglite: { BDP_PGLITE_DIR: "/tmp/typegraph-bdp-cli-test" },
  postgres: { BDP_POSTGRES_URL: "postgres://127.0.0.1/scope" },
  nicia,
};

function run(mode: string, env: NodeJS.ProcessEnv) {
  return spawnSync(process.execPath, [cli, mode], {
    encoding: "utf8",
    env,
    timeout: 5000,
  });
}

describe("provider CLI", () => {
  it("describes the modes without opening a store or requiring credentials", () => {
    const result = run("--help", {});
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(
      "Usage: typegraph-bdp <sqlite|pglite|postgres|nicia>",
    );
    expect(result.stderr).toBe("");
  });

  it.each<[string, string, NodeJS.ProcessEnv, string]>([
    [
      "an invalid scope URL",
      "sqlite",
      { BDP_BASE_URL: `${baseUrl}?query` },
      "BDP_BASE_URL",
    ],
    [
      "an in-memory SQLite database",
      "sqlite",
      { BDP_BASE_URL: baseUrl, BDP_SQLITE_PATH: ":memory:" },
      "Expected a SQLite file path",
    ],
    [
      "a blank PGlite data directory",
      "pglite",
      { BDP_BASE_URL: baseUrl, BDP_PGLITE_DIR: " " },
      "Expected a PGlite data directory",
    ],
    [
      "a PostgreSQL URL of another scheme",
      "postgres",
      { BDP_BASE_URL: baseUrl, BDP_POSTGRES_URL: "mysql://127.0.0.1/scope" },
      "Expected a postgres:// connection URL",
    ],
    [
      "Nicia mode without an inbound token",
      "nicia",
      { BDP_BASE_URL: baseUrl, ...nicia },
      "BDP_TOKEN: Required for Nicia mode",
    ],
    [
      "a Nicia reply log that would not outlive the process",
      "nicia",
      {
        BDP_BASE_URL: baseUrl,
        BDP_TOKEN: validToken,
        ...nicia,
        NICIA_REPLY_LOG: ":memory:",
      },
      "Expected a SQLite file path",
    ],
  ])("refuses %s before opening a store", (_case, mode, env, reason) => {
    const result = run(mode, env);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(reason);
  });

  it.each([
    [
      "shorter than 32 characters",
      "short-but-valid-b64token",
      "Expected a bearer token of at least 32 characters",
    ],
    [
      "outside the bearer token alphabet",
      "a token with spaces that is long enough",
      "Expected an RFC 6750 bearer token",
    ],
  ])(
    "refuses a BDP_TOKEN %s before provider startup",
    (_case, token, reason) => {
      for (const mode of ["sqlite", "nicia"]) {
        const result = run(mode, {
          BDP_BASE_URL: baseUrl,
          BDP_TOKEN: token,
          ...ownSettings[mode],
        });
        expect(result.status).toBe(1);
        expect(result.stderr).toBe(`typegraph-bdp: BDP_TOKEN: ${reason}\n`);
      }
    },
  );

  // Every mode's own settings are valid, so the only refusal is the stray one.
  it.each([
    ["sqlite", "BDP_PGLITE_DIR", { BDP_PGLITE_DIR: "/tmp/elsewhere" }],
    ["pglite", "BDP_SQLITE_PATH", { BDP_SQLITE_PATH: "/tmp/elsewhere.db" }],
    ["postgres", "NICIA_BRAIN", { NICIA_BRAIN: "disposable" }],
    [
      "nicia",
      "BDP_POSTGRES_URL",
      { BDP_POSTGRES_URL: "postgres://127.0.0.1/elsewhere" },
    ],
  ])(
    "refuses %s mode given %s, a setting of another mode, before opening its store",
    (mode, stray, strayEnv) => {
      const result = run(mode, {
        BDP_BASE_URL: baseUrl,
        BDP_TOKEN: validToken,
        ...ownSettings[mode],
        ...strayEnv,
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toBe(
        `typegraph-bdp: (root): Refused in ${mode} mode: ${stray}\n`,
      );
    },
  );
});
