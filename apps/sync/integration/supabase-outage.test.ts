import { randomUUID } from "node:crypto";
import { SYNC_CLOSE_CODES } from "@syncboard/core/sync-status";
import { initialOrders } from "@syncboard/core/ordering";
import { insertCard } from "@syncboard/core/board-doc";
import { afterAll, describe, expect, it } from "vitest";
import {
  WITHOUT_DATABASE,
  cleanUp,
  connectRaw,
  openBoard,
  startSyncServer,
  tempDir,
  varsFile,
  waitUntil,
  type SyncServer,
} from "./helpers";

// Needs no database: Supabase is "down" because the server is given a
// connection string that nothing answers. Runs in CI as well.
const PORT = 8791;
const UNREACHABLE = "postgresql://nobody:not-a-real-password@127.0.0.1:9/none";

describe("the sync server while Supabase is down", () => {
  const storage = tempDir("outage-storage");
  const settings = tempDir("outage-settings");
  const downSettings = varsFile(settings, { DATABASE_URL: UNREACHABLE });
  let server: SyncServer | null = null;

  async function start(envFile: string): Promise<SyncServer> {
    server = await startSyncServer({
      port: PORT,
      persistTo: storage,
      envFile,
      secret: UNREACHABLE,
    });
    return server;
  }

  async function stop(): Promise<void> {
    await server?.stop();
    server = null;
  }

  afterAll(async () => {
    await stop();
    cleanUp(storage);
    cleanUp(settings);
  });

  it("refuses a board it has no copy of, never serving it empty, and keeps working from the copy it has", async () => {
    // A server without a database seeds the demo board into the room's own
    // storage.
    let up = await start(WITHOUT_DATABASE);
    const first = await openBoard(up.host, "demo");
    const seeded = first.cardTitles();
    expect(seeded.length).toBeGreaterThan(0);
    first.close();
    await stop();

    // The same storage, now told to write to a Supabase that does not answer.
    up = await start(downSettings);

    const unknown = await connectRaw(up.host, randomUUID());
    expect(unknown).toEqual({
      code: SYNC_CLOSE_CODES.storageUnavailable,
      reason: "storage unavailable",
      messages: 0,
    });

    const second = await openBoard(up.host, "demo");
    expect(second.cardTitles().sort()).toEqual([...seeded].sort());
    insertCard(second.doc, {
      id: "outage-card",
      columnId: "seed-column-1",
      order: initialOrders(1)[0]!,
      title: "Written while Supabase was down",
      createdBy: "integration-test",
      createdAt: Date.now(),
    });
    await waitUntil(
      () => up.output().includes("could not write to Supabase (1 in a row)"),
      45_000,
      "the server to report Supabase behind",
    );
    second.close();
    expect(up.printedSecret()).toBe(false);
    await stop();

    // The change is in the room's own storage.
    up = await start(WITHOUT_DATABASE);
    const third = await openBoard(up.host, "demo");
    expect(third.cardTitles()).toContain("Written while Supabase was down");
    third.close();
  });
});
