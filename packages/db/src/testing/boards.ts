import { inArray } from "drizzle-orm";
import type { Db } from "../client";
import { boards } from "../schema";

/**
 * Board rows for tests against the development database. Only tests create
 * boards this way; the app creates them in M5.
 */
export async function createTestBoard(
  db: Db,
  id: string,
  title: string,
): Promise<void> {
  await db.insert(boards).values({ id, title });
}

/** Deletes the given boards; their snapshots go with them. */
export async function deleteTestBoards(
  db: Db,
  ids: readonly string[],
): Promise<void> {
  if (ids.length > 0) await db.delete(boards).where(inArray(boards.id, ids));
}

export { testDatabaseUrl } from "./database";
