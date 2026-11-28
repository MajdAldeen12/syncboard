import {
  durableObjectSnapshotStore,
  type KeyValueStorage,
} from "./durable-object-store";
import type { SnapshotStore } from "./room-load";

/** A store that can also catch up with a copy that fell behind. */
export interface RoomStore extends SnapshotStore {
  /**
   * Sends the working copy on if the last attempt failed. True when the
   * copy elsewhere is now up to date.
   */
  flush(boardId: string): Promise<boolean>;
}

export interface WriteThroughOptions {
  /** The room's own storage: the working copy. */
  readonly storage: KeyValueStorage;
  /** Where every change is written on to: Supabase. */
  readonly remote: SnapshotStore;
  /**
   * Called when a write to the remote failed, with how many attempts in a
   * row have failed. The working copy has the change; the room should try
   * again later (see `retryDelayMs`).
   */
  readonly onRemoteBehind: (
    error: unknown,
    attempts: number,
  ) => void | Promise<void>;
}

/** Failed attempts since the remote last had the working copy. */
const BEHIND_KEY = "supabaseBehind";

interface Behind {
  readonly attempts: number;
}

/**
 * Keeps the document in the room's own storage and writes every change on
 * to Supabase.
 *
 * The room's storage is the working copy: it is read on every wake-up,
 * which happens after any ten idle seconds, and it answers in milliseconds
 * and is there when Supabase is not. Supabase is read only when the room
 * has no copy of its own, which is when the board is restored from it.
 *
 * A failed write to Supabase does not fail the save. The change is in the
 * working copy, the failure is counted in the room's storage, and
 * `onRemoteBehind` is told so that the room can try again with `flush`.
 *
 * Writes to Supabase go one at a time, in the order the saves were made,
 * so an older snapshot never lands after a newer one.
 *
 * See docs/decisions/0007-supabase-persistence.md.
 */
export function writeThroughStore(options: WriteThroughOptions): RoomStore {
  const { storage, remote } = options;
  const local = durableObjectSnapshotStore(storage);
  let queue: Promise<unknown> = Promise.resolve();

  function oneAtATime<T>(task: () => Promise<T>): Promise<T> {
    const run = queue.then(task, task);
    queue = run.catch(() => {});
    return run;
  }

  async function writeRemote(
    boardId: string,
    snapshot: Uint8Array,
  ): Promise<boolean> {
    try {
      await remote.save(boardId, snapshot);
    } catch (error) {
      const previous = await storage.get<Behind>(BEHIND_KEY);
      const attempts = (previous?.attempts ?? 0) + 1;
      await storage.put(BEHIND_KEY, { attempts } satisfies Behind);
      await options.onRemoteBehind(error, attempts);
      return false;
    }
    await storage.delete(BEHIND_KEY);
    return true;
  }

  return {
    async load(boardId) {
      const working = await local.load(boardId);
      if (working) return working;

      // No working copy: this is a board the room has never held, or one
      // whose working copy is gone. Supabase decides which. If it cannot be
      // asked, this throws and the room refuses the board.
      const restored = await remote.load(boardId);
      if (restored) await local.save(boardId, restored);
      return restored;
    },

    save(boardId, snapshot) {
      return oneAtATime(async () => {
        await local.save(boardId, snapshot);
        await writeRemote(boardId, snapshot);
      });
    },

    flush(boardId) {
      return oneAtATime(async () => {
        if (!(await storage.get<Behind>(BEHIND_KEY))) return true;
        const working = await local.load(boardId);
        if (!working) {
          await storage.delete(BEHIND_KEY);
          return true;
        }
        return writeRemote(boardId, working);
      });
    },
  };
}

const FIRST_RETRY_MS = 30_000;
const LAST_RETRY_MS = 60 * 60_000;

/**
 * How long to wait before trying Supabase again after `attempts` failures
 * in a row: 30 s, doubling, at most an hour. A free Supabase project that
 * has been paused stays down for days; each attempt wakes the room.
 */
export function retryDelayMs(attempts: number): number {
  const doublings = Math.max(0, Math.min(attempts - 1, 20));
  return Math.min(FIRST_RETRY_MS * 2 ** doublings, LAST_RETRY_MS);
}
