import type { SnapshotStore } from "./room-load";
import { TimeoutError, withTimeout } from "./timeout";

/** One connection to the `board_snapshots` table, for one operation. */
export interface SnapshotTable {
  read(boardRowId: string): Promise<Uint8Array | null>;
  write(boardRowId: string, snapshot: Uint8Array): Promise<void>;
  /**
   * Ends the connection. `abandon` is true after a timeout: the connection
   * is dropped at once rather than left to finish.
   */
  close(abandon: boolean): Promise<void>;
}

export interface SupabaseStoreOptions {
  /** Opens a connection. Each load and save gets its own. */
  readonly open: () => SnapshotTable;
  /** The `boards.id` a room is stored under, or null if it has none. */
  readonly rowIdFor: (room: string) => string | null;
  readonly loadTimeoutMs: number;
  readonly saveTimeoutMs: number;
}

/**
 * Keeps a room's document in Supabase Postgres, one row per board.
 *
 * A connection is opened for each load and save and closed after it. The
 * room is a hibernating Durable Object, dropped from memory after about ten
 * idle seconds, so there is never a connection worth keeping.
 */
export function supabaseSnapshotStore(
  options: SupabaseStoreOptions,
): SnapshotStore {
  async function withTable<T>(
    work: (table: SnapshotTable) => Promise<T>,
    ms: number,
    what: string,
  ): Promise<T> {
    const table = options.open();
    let abandon = false;
    try {
      return await withTimeout(work(table), ms, what);
    } catch (error) {
      abandon = error instanceof TimeoutError;
      throw error;
    } finally {
      await table.close(abandon).catch(() => {});
    }
  }

  return {
    async load(room) {
      const rowId = options.rowIdFor(room);
      if (!rowId) return null;
      return withTable(
        (table) => table.read(rowId),
        options.loadTimeoutMs,
        `Reading the snapshot of ${room}`,
      );
    },

    async save(room, snapshot) {
      const rowId = options.rowIdFor(room);
      if (!rowId) {
        throw new Error(`Board ${room} has no row in Postgres to save to.`);
      }
      await withTable(
        (table) => table.write(rowId, snapshot),
        options.saveTimeoutMs,
        `Writing the snapshot of ${room}`,
      );
    },
  };
}
