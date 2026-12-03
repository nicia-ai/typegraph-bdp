import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const cli = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));
const baseUrl = "http://127.0.0.1:8787/smoke/";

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

  it("rejects an invalid scope URL before provider startup", () => {
    const result = run("sqlite", { BDP_BASE_URL: `${baseUrl}?query` });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("BDP_BASE_URL");
  });

  it("requires a file-backed database for sqlite mode", () => {
    const result = run("sqlite", {
      BDP_BASE_URL: baseUrl,
      BDP_SQLITE_PATH: ":memory:",
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Expected a SQLite file path");
  });

  it("requires a data directory for pglite mode", () => {
    const result = run("pglite", {
      BDP_BASE_URL: baseUrl,
      BDP_PGLITE_DIR: " ",
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Expected a PGlite data directory");
  });

  it("requires a PostgreSQL connection URL before connecting", () => {
    const result = run("postgres", {
      BDP_BASE_URL: baseUrl,
      BDP_POSTGRES_URL: "mysql://127.0.0.1/scope",
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Expected a postgres:// connection URL");
  });

  it("requires an inbound token before checking the Nicia Brain identity", () => {
    const result = run("nicia", {
      BDP_BASE_URL: baseUrl,
      NICIA_API_ORIGIN: "https://nicia.example.test",
      NICIA_BRAIN: "disposable",
      NICIA_BRAIN_ID: "brain-fixture",
      NICIA_BRAIN_KEY: "nbk_fixture",
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("BDP_TOKEN: Required for Nicia mode");
  });
});
