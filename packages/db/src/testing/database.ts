import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const WEB_ENV = fileURLToPath(
  new URL("../../../../apps/web/.env.local", import.meta.url),
);

/**
 * The development database's connection string for tests that need the real
 * thing: DATABASE_URL from the environment, or else from apps/web/.env.local.
 * Null where neither has it, as in CI; such tests skip themselves.
 */
export function testDatabaseUrl(): string | null {
  if (!process.env.DATABASE_URL && existsSync(WEB_ENV)) {
    process.loadEnvFile(WEB_ENV);
  }
  return process.env.DATABASE_URL || null;
}
