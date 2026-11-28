// Applies the migrations in ../drizzle that the database has not had yet.
//
//   pnpm --filter @syncboard/db migrate
//
// Connects with DATABASE_URL, Supabase's transaction pooler (port 6543), the
// same connection the app uses. drizzle-kit's own `migrate` is not used: it
// cannot switch prepared statements off, which the transaction pooler needs,
// and the session pooler (port 5432) does not answer from every network.
// Drizzle's migrator needs no session state: it runs the pending migrations
// in one transaction and records them in drizzle.__drizzle_migrations.
// See docs/decisions/0007-supabase-persistence.md.
//
// DATABASE_URL comes from the environment, or else from apps/web/.env.local.
// Nothing from it is printed.
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";

const migrationsFolder = fileURLToPath(new URL("../drizzle", import.meta.url));
const webEnv = fileURLToPath(
  new URL("../../../apps/web/.env.local", import.meta.url),
);

if (!process.env.DATABASE_URL && existsSync(webEnv)) {
  process.loadEnvFile(webEnv);
}
const url = process.env.DATABASE_URL;
if (!url) {
  console.error(
    "DATABASE_URL is not set, and apps/web/.env.local does not set it.",
  );
  process.exit(1);
}

const client = postgres(url, {
  prepare: false,
  max: 1,
  ssl: "require",
  connect_timeout: 15,
  onnotice: () => {},
});

try {
  await migrate(drizzle({ client }), { migrationsFolder });
  const rows = await client`
    select count(*)::int as applied from drizzle.__drizzle_migrations`;
  console.log(`Migrations applied. The database has ${rows[0].applied}.`);
} catch (error) {
  // A connection error can quote the address it tried; never the password,
  // but print only the code and the first line to be safe.
  const message = String(error?.message ?? error).split("\n")[0];
  console.error(
    `Migration failed: ${error?.code ?? ""} ${message.replaceAll(url, "<DATABASE_URL>")}`,
  );
  process.exitCode = 1;
} finally {
  await client.end({ timeout: 5 });
}
