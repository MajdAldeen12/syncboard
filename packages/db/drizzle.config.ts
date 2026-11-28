import { defineConfig } from "drizzle-kit";

// `pnpm --filter @syncboard/db generate` writes a migration for any change to
// the schema. It compares against the snapshots in ./drizzle and needs no
// database. Migrations are applied with `pnpm --filter @syncboard/db migrate`
// (src/migrate.ts), not with drizzle-kit: see
// docs/decisions/0007-supabase-persistence.md.
export default defineConfig({
  dialect: "postgresql",
  schema: "./src/schema.ts",
  out: "./drizzle",
  // Supabase's own schemas (auth, storage, ...) are not ours to manage.
  schemaFilter: ["public"],
});
