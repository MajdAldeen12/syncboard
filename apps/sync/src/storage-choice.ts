import { DEMO_BOARD_ID } from "./seed";
import { DEMO_BOARD_ROW_ID } from "@syncboard/db";

const BOARD_ROW_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The `boards.id` a room is stored under in Postgres. The demo room is
 * named "demo"; every other board's room is named by its id (from M5).
 * Any other name has no row, and nothing about it is sent to Postgres.
 */
export function boardRowIdFor(room: string): string | null {
  if (room === DEMO_BOARD_ID) return DEMO_BOARD_ROW_ID;
  return BOARD_ROW_ID.test(room) ? room : null;
}

export type StorageKind =
  /** The room's own storage, with every change written on to Supabase. */
  | "write-through"
  /** The room's own storage only. */
  | "durable-object"
  /** A store that always fails, for tests of a storage outage. */
  | "failing";

export interface StorageOptions {
  readonly allowTestBoards: boolean;
  /** Whether the server was given a database to write to. */
  readonly databaseConfigured: boolean;
}

/**
 * Where a room keeps its document. Supabase is used whenever a database is
 * configured, except for test boards: they are throwaway, made by the
 * hundred, and must work in CI where there is no database.
 */
export function chooseStorage(
  room: string,
  options: StorageOptions,
): StorageKind {
  if (options.allowTestBoards && room.startsWith("test-fail-")) {
    return "failing";
  }
  if (options.allowTestBoards && room.startsWith("test-")) {
    return "durable-object";
  }
  return options.databaseConfigured ? "write-through" : "durable-object";
}
