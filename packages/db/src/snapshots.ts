import { and, eq, sql } from "drizzle-orm";
import type { Db } from "./client";
import { boardSnapshots, boards } from "./schema";

/** A snapshot was written for a board that has no row in `boards`. */
export class BoardRowMissingError extends Error {
  constructor(readonly boardId: string) {
    super(`Board ${boardId} has no row in boards.`);
    this.name = "BoardRowMissingError";
  }
}

/**
 * The board's stored document, or null if it has none. A snapshot left
 * from an earlier generation of the board (before it was started afresh)
 * does not count.
 */
export async function readSnapshot(
  db: Db,
  boardId: string,
): Promise<Uint8Array | null> {
  const [row] = await db
    .select({ state: boardSnapshots.state })
    .from(boardSnapshots)
    .innerJoin(
      boards,
      and(
        eq(boards.id, boardSnapshots.boardId),
        eq(boards.docGeneration, boardSnapshots.generation),
      ),
    )
    .where(eq(boardSnapshots.boardId, boardId));
  return row?.state ?? null;
}

/**
 * Stores the board's document under its current generation, replacing the
 * one before. One statement, so it either happens whole or not at all.
 * Throws `BoardRowMissingError` if the board has no row: only whoever
 * creates boards makes rows, never this.
 */
export async function writeSnapshot(
  db: Db,
  boardId: string,
  state: Uint8Array,
): Promise<void> {
  const written = await db.execute<{ board_id: string }>(sql`
    insert into ${boardSnapshots}
      (board_id, generation, state, size_bytes, updated_at)
    select ${boards.id}, ${boards.docGeneration}, ${state}::bytea,
      ${state.byteLength}, now()
    from ${boards}
    where ${boards.id} = ${boardId}
    on conflict (board_id) do update set
      generation = excluded.generation,
      state = excluded.state,
      size_bytes = excluded.size_bytes,
      updated_at = excluded.updated_at
    returning board_id`);
  if (written.length === 0) throw new BoardRowMissingError(boardId);
}
