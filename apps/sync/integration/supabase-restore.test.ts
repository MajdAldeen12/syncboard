import { randomUUID } from "node:crypto";
import { createSeedBoard } from "@syncboard/core/board";
import { encodeBoardState, insertCard } from "@syncboard/core/board-doc";
import { initialOrders } from "@syncboard/core/ordering";
import {
  connectDatabase,
  readSnapshot,
  writeSnapshot,
  type Database,
} from "@syncboard/db";
import { createTestBoard, deleteTestBoards } from "@syncboard/db/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  DEV_VARS,
  cleanUp,
  devDatabaseUrl,
  openBoard,
  startSyncServer,
  tempDir,
  titlesInSnapshot,
  waitUntil,
  type SyncServer,
} from "./helpers";

// Needs the development database in apps/sync/.dev.vars. Skipped where there
// is none, as in CI.
const url = devDatabaseUrl();
const PORT = 8792;

describe.skipIf(!url)("restarting the sync server", () => {
  const boardId = randomUUID();
  const firstStorage = tempDir("restore-first");
  const secondStorage = tempDir("restore-second");
  let database: Database;
  let server: SyncServer | null = null;

  beforeAll(async () => {
    // The board is created as the web app will create boards (M5): a row
    // and its first snapshot. Its room is named by its id.
    database = connectDatabase(url!, { tls: true });
    await createTestBoard(database.db, boardId, "Sync server restart test");
    await writeSnapshot(
      database.db,
      boardId,
      encodeBoardState(createSeedBoard()),
    );
  });

  afterAll(async () => {
    await server?.stop();
    await deleteTestBoards(database.db, [boardId]);
    await database.close();
    cleanUp(firstStorage);
    cleanUp(secondStorage);
  });

  it("restores the board from Supabase when the room's own storage is gone", async () => {
    server = await startSyncServer({
      port: PORT,
      persistTo: firstStorage,
      envFile: DEV_VARS,
      secret: url!,
    });
    const before = await openBoard(server.host, boardId);
    expect(before.cardTitles()).toContain("Open the demo board");
    const title = `Kept in Supabase ${boardId.slice(0, 8)}`;
    insertCard(before.doc, {
      id: "restart-card",
      columnId: "seed-column-1",
      order: initialOrders(1)[0]!,
      title,
      createdBy: "integration-test",
      createdAt: Date.now(),
    });

    // Written on to Supabase by the room's save, 2 s after the change.
    await waitUntil(
      async () => {
        const stored = await readSnapshot(database.db, boardId);
        return stored !== null && titlesInSnapshot(stored).includes(title);
      },
      60_000,
      "the change to reach Supabase",
    );
    before.close();
    await server.stop();

    // A new server whose Durable Object storage is empty: only Supabase has
    // the board. The client starts empty too, like a fresh browser.
    server = await startSyncServer({
      port: PORT,
      persistTo: secondStorage,
      envFile: DEV_VARS,
      secret: url!,
    });
    const after = await openBoard(server.host, boardId);
    expect(after.cardTitles()).toContain(title);
    expect(after.cardTitles()).toContain("Open the demo board");
    after.close();
    expect(server.printedSecret()).toBe(false);
  });
});
