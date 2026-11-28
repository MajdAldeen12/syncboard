import { defineConfig } from "vitest/config";

// Tests that need the real database skip themselves when no connection
// string is configured (see src/testing/database.ts), as in CI.
export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    environment: "node",
    // The database is far away: connecting from the development machine
    // took up to 4 s, and each query a few hundred ms.
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
