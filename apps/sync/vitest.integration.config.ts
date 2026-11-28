import { defineConfig } from "vitest/config";

// These tests start the real sync server under `wrangler dev` and talk to it
// as the browser does. One file at a time: each starts and stops servers.
// The restart test needs the development database and skips itself without
// one (as in CI); the outage test needs none.
export default defineConfig({
  test: {
    include: ["integration/**/*.test.ts"],
    environment: "node",
    fileParallelism: false,
    testTimeout: 240_000,
    hookTimeout: 60_000,
  },
});
