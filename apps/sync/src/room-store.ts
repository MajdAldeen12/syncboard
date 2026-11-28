import { connectDatabase, readSnapshot, writeSnapshot } from "@syncboard/db";
import {
  durableObjectSnapshotStore,
  type KeyValueStorage,
} from "./durable-object-store";
import type { StorageKind } from "./storage-choice";
import { boardRowIdFor } from "./storage-choice";
import { supabaseSnapshotStore, type SnapshotTable } from "./supabase-store";
import { writeThroughStore, type RoomStore } from "./write-through-store";

/**
 * How long a room waits for Supabase. A load runs while the room holds
 * every other event back (`blockConcurrencyWhile`, which Cloudflare ends
 * after 30 s), so it must give up well before that.
 */
export const LOAD_TIMEOUT_MS = 20_000;
/** A save holds nothing back, so it may take longer, for a large board. */
export const SAVE_TIMEOUT_MS = 30_000;

export interface RoomStoreOptions {
  readonly kind: StorageKind;
  /** The room's own Durable Object storage. */
  readonly storage: KeyValueStorage;
  /** Opens a connection to the snapshots table in Postgres. */
  readonly openTable: () => SnapshotTable;
  readonly onRemoteBehind: (
    error: unknown,
    attempts: number,
  ) => void | Promise<void>;
}

/** The store a room keeps its document in. */
export function createRoomStore(options: RoomStoreOptions): RoomStore {
  switch (options.kind) {
    case "write-through":
      return writeThroughStore({
        storage: options.storage,
        remote: supabaseSnapshotStore({
          open: options.openTable,
          rowIdFor: boardRowIdFor,
          loadTimeoutMs: LOAD_TIMEOUT_MS,
          saveTimeoutMs: SAVE_TIMEOUT_MS,
        }),
        onRemoteBehind: options.onRemoteBehind,
      });
    case "durable-object":
      return {
        ...durableObjectSnapshotStore(options.storage),
        flush: async () => true,
      };
    case "failing":
      return {
        load: async () => {
          throw new Error("Storage failure requested by a test board.");
        },
        save: async () => {},
        flush: async () => true,
      };
  }
}

/**
 * A connection to the snapshots table through Supabase's transaction
 * pooler, as a Worker can make one: unencrypted. A Worker's TLS trusts only
 * public certificate authorities and Supabase signs its pooler's
 * certificate with its own, so it cannot be verified, and a Worker cannot
 * skip verification either. Locally that leaves a plain connection (the
 * password is not sent: the pooler uses SCRAM). A deployment connects
 * through Hyperdrive instead, which verifies Supabase's certificate.
 * See docs/decisions/0007-supabase-persistence.md.
 */
export function postgresTable(connectionString: string): SnapshotTable {
  const database = connectDatabase(connectionString, {
    tls: false,
    connectTimeoutSeconds: 10,
  });
  return {
    read: (rowId) => readSnapshot(database.db, rowId),
    write: (rowId, snapshot) => writeSnapshot(database.db, rowId, snapshot),
    close: (abandon) => (abandon ? database.destroy() : database.close()),
  };
}
