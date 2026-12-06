import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/unit/**/*.test.ts"],
    globals: false,
    environment: "node",
    // Most suites open real databases or workerd. PGlite runs synchronous WASM
    // that blocks the event loop for seconds, so the 5 s default fires late or
    // not at all and guards nothing; this bound still catches a hung test.
    testTimeout: 120_000,
    hookTimeout: 120_000,
  },
});
