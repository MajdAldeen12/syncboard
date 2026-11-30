import { generateKeyPairSync } from "node:crypto";
import { defineConfig, devices } from "@playwright/test";
import {
  LOOPBACK,
  SYNC_HOST,
  SYNC_PORT,
  WEB_ORIGIN,
  WEB_PORT,
} from "./e2e/ports";

const isCI = Boolean(process.env.CI);

// A ticket key pair for this run only: the web app signs with one half, the
// sync server checks with the other. A developer's own keys in .env.local
// and .dev.vars are never used. (Workers load this file too and make pairs
// of their own, but only this process starts the servers.)
const keys = generateKeyPairSync("ed25519");
const TICKET_PRIVATE_KEY = keys.privateKey
  .export({ format: "der", type: "pkcs8" })
  .toString("base64");
const TICKET_PUBLIC_KEY = keys.publicKey
  .export({ format: "der", type: "spki" })
  .toString("base64");

export default defineConfig({
  testDir: "./e2e",
  workers: 1,
  forbidOnly: isCI,
  retries: isCI ? 1 : 0,
  reporter: isCI ? "github" : "list",
  use: {
    baseURL: WEB_ORIGIN,
    // Keeps a step-by-step DOM recording of any test that fails.
    trace: "retain-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: [
    {
      // The real sync server, run locally. ALLOW_TEST_BOARDS lets each test
      // use a board of its own (see apps/sync/src/seed.ts). Its storage goes
      // to a folder that `pnpm e2e` empties before each run. Its settings
      // come from without-database.vars instead of .dev.vars, so it never
      // writes to a developer's Supabase project: every board stays in
      // Durable Object storage, as in CI. Supabase is covered by the sync
      // server's integration tests (apps/sync/integration).
      // --var takes precedence over the settings file: only the test web
      // app's pages may connect, with tickets signed by this run's key.
      command: `pnpm --filter @syncboard/sync exec wrangler dev --ip ${LOOPBACK} --port ${SYNC_PORT} --var ALLOW_TEST_BOARDS:1 --var ALLOWED_ORIGINS:${WEB_ORIGIN} --var SYNC_TICKET_PUBLIC_KEY:${TICKET_PUBLIC_KEY} --persist-to .wrangler/e2e --env-file without-database.vars`,
      url: `http://${SYNC_HOST}/health`,
      reuseExistingServer: false,
      timeout: 120_000,
    },
    {
      // Tests run against a production build. A dev server compiles on
      // demand and stalls when test artifacts are written into the project
      // folder. The build goes to its own folder because it has test-only
      // settings switched on.
      command: `pnpm exec next build && pnpm exec next start --hostname ${LOOPBACK} --port ${WEB_PORT}`,
      url: `${WEB_ORIGIN}/demo`,
      reuseExistingServer: false,
      timeout: 240_000,
      env: {
        NEXT_DIST_DIR: ".next-e2e",
        NEXT_PUBLIC_SYNC_HOST: SYNC_HOST,
        NEXT_PUBLIC_ALLOW_TEST_BOARDS: "1",
        // Set here, it wins over the one in .env.local.
        SYNC_TICKET_PRIVATE_KEY: TICKET_PRIVATE_KEY,
      },
    },
  ],
});
