# SyncBoard

A real-time collaborative kanban board. Several people can drag cards, edit text and see each other's cursors, and edits made offline merge cleanly on reconnect.

> **Status:** early development, local only. The board at `/demo` has drag and drop (mouse, touch and keyboard) and live text editing, and syncs through a sync server that runs on your machine: open it in two browsers and watch one follow the other, with each person's avatar, pointer and "is editing" tag. Each browser keeps its own copy, so edits made while disconnected merge when the connection returns. The home page introduces the project with GSAP animation. Given a Supabase database, the sync server also writes every board through to Postgres and restores it from there. Nothing is deployed yet; sign-in and sharing are still to come. See [docs/PLAN.md](docs/PLAN.md) for the architecture and milestones.

## Stack

Next.js (App Router), TypeScript, Tailwind CSS, Yjs, a Cloudflare Workers sync server, Supabase (Postgres + Auth) with Drizzle, dnd-kit, Motion and GSAP.

## Getting started

Requires Node.js 22.12 or newer and pnpm 12.

```bash
pnpm install
```

The sync server only lets in browsers that bring a ticket signed by the web app. Make the key pair once; this writes it into `apps/web/.env.local` and `apps/sync/.dev.vars` without printing it:

```bash
node scripts/ticket-keys.mjs
```

```bash
pnpm dev
```

This starts the web app on `http://localhost:3000` and the sync server on `http://127.0.0.1:8787`. Open `http://localhost:3000/demo`.

That is all the board needs. Everyone on the demo board is a guest with a made-up name, kept in a cookie. Without a database, the sync server keeps boards in its own local storage. To keep them in Supabase as well:

1. Create a Supabase project.
2. Put its transaction pooler connection string (port 6543) in `apps/web/.env.local` and `apps/sync/.dev.vars` as `DATABASE_URL`. See `.env.example`.
3. Create the tables:

   ```bash
   pnpm --filter @syncboard/db migrate
   ```

`docs/decisions/0007-supabase-persistence.md` explains how the sync server uses the database.

The browser tests need a browser installed once:

```bash
pnpm --filter @syncboard/web exec playwright install chromium
```

## Scripts

| Command             | What it does                            |
| ------------------- | --------------------------------------- |
| `pnpm dev`          | Run the web app and the sync server     |
| `pnpm build`        | Production build of the web app         |
| `pnpm lint`         | ESLint across all packages              |
| `pnpm typecheck`    | TypeScript across all packages          |
| `pnpm test`         | Unit and integration tests (Vitest)     |
| `pnpm e2e`          | Browser tests (Playwright)              |
| `pnpm format`       | Format the repository with Prettier     |
| `pnpm format:check` | Check formatting without changing files |

## Repository layout

- `apps/web`: the Next.js app
- `apps/sync`: the sync server, a Cloudflare Worker with one Durable Object per board
- `packages/core`: framework-free logic (board store, Yjs board model, text editing, ordering, sync status, permissions), unit tested
- `packages/db`: the Postgres schema (Drizzle), its migrations, and the snapshot queries
- `docs/`: the build plan and decision records

## Licence

SyncBoard's own code is under the [MIT licence](LICENSE). Its dependencies keep their own licences. In particular, [GSAP](https://gsap.com), used on the landing page and installed from npm, is under the [GSAP Standard License](https://gsap.com/standard-license), not MIT.
