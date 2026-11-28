import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connectDatabase, type Database } from "./client";
import { boardSnapshots, boards } from "./schema";
import { BoardRowMissingError, readSnapshot, writeSnapshot } from "./snapshots";
import {
  createTestBoard,
  deleteTestBoards,
  testDatabaseUrl,
} from "./testing/boards";

const url = testDatabaseUrl();

// Runs against the development database. Each test makes its own board rows
// and they are deleted at the end.
describe.skipIf(!url)("board snapshots in Postgres", () => {
  let database: Database;
  const created: string[] = [];

  async function newBoard(): Promise<string> {
    const id = randomUUID();
    created.push(id);
    await createTestBoard(database.db, id, "packages/db test board");
    return id;
  }

  beforeAll(() => {
    database = connectDatabase(url!, { tls: true });
  });

  afterAll(async () => {
    await deleteTestBoards(database.db, created);
    await database.close();
  });

  it("returns what was written, as a plain Uint8Array", async () => {
    const id = await newBoard();
    const state = new Uint8Array([0, 1, 2, 254, 255]);

    await writeSnapshot(database.db, id, state);
    const read = await readSnapshot(database.db, id);

    expect(read).toEqual(state);
    expect(Object.getPrototypeOf(read)).toBe(Uint8Array.prototype);
  });

  it("replaces the previous snapshot and records its size and generation", async () => {
    const id = await newBoard();

    await writeSnapshot(database.db, id, new Uint8Array([1, 1, 1]));
    await writeSnapshot(database.db, id, new Uint8Array([2, 2]));

    expect(await readSnapshot(database.db, id)).toEqual(new Uint8Array([2, 2]));
    const [row] = await database.db
      .select({
        sizeBytes: boardSnapshots.sizeBytes,
        generation: boardSnapshots.generation,
      })
      .from(boardSnapshots)
      .where(eq(boardSnapshots.boardId, id));
    expect(row).toEqual({ sizeBytes: 2, generation: 1 });
  });

  it("has nothing for a board without a snapshot", async () => {
    const id = await newBoard();

    expect(await readSnapshot(database.db, id)).toBeNull();
  });

  it("has nothing for a board that does not exist", async () => {
    expect(await readSnapshot(database.db, randomUUID())).toBeNull();
  });

  it("refuses to write a snapshot for a board that does not exist", async () => {
    const id = randomUUID();

    await expect(
      writeSnapshot(database.db, id, new Uint8Array([1])),
    ).rejects.toBeInstanceOf(BoardRowMissingError);
    expect(await readSnapshot(database.db, id)).toBeNull();
  });

  it("ignores a snapshot of an earlier generation of the board", async () => {
    const id = await newBoard();
    await writeSnapshot(database.db, id, new Uint8Array([7]));

    await database.db
      .update(boards)
      .set({ docGeneration: 2 })
      .where(eq(boards.id, id));

    expect(await readSnapshot(database.db, id)).toBeNull();
  });

  it("writes the board's current generation", async () => {
    const id = await newBoard();
    await database.db
      .update(boards)
      .set({ docGeneration: 3 })
      .where(eq(boards.id, id));

    await writeSnapshot(database.db, id, new Uint8Array([9]));

    expect(await readSnapshot(database.db, id)).toEqual(new Uint8Array([9]));
  });
});
