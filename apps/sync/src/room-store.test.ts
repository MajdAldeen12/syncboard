import { DEMO_BOARD_ROW_ID } from "@syncboard/db";
import { describe, expect, it } from "vitest";
import type { KeyValueStorage } from "./durable-object-store";
import { createRoomStore } from "./room-store";
import type { SnapshotTable } from "./supabase-store";

function fakeStorage(): KeyValueStorage {
  const data = new Map<string, unknown>();
  return {
    get: async <T>(key: string) => data.get(key) as T | undefined,
    put: async (key: string, value: unknown) => {
      data.set(key, value);
    },
    delete: async (key: string) => data.delete(key),
  };
}

function fakeTables() {
  const written: [string, Uint8Array][] = [];
  let opened = 0;
  return {
    written,
    get opened() {
      return opened;
    },
    open: (): SnapshotTable => {
      opened++;
      return {
        read: async () => null,
        write: async (rowId, snapshot) => {
          written.push([rowId, snapshot]);
        },
        close: async () => {},
      };
    },
  };
}

const onRemoteBehind = () => {};

describe("createRoomStore", () => {
  it("writes through to the board's row in Postgres", async () => {
    const tables = fakeTables();
    const store = createRoomStore({
      kind: "write-through",
      storage: fakeStorage(),
      openTable: tables.open,
      onRemoteBehind,
    });

    await store.save("demo", new Uint8Array([4]));

    expect(tables.written).toEqual([[DEMO_BOARD_ROW_ID, new Uint8Array([4])]]);
    expect(await store.load("demo")).toEqual(new Uint8Array([4]));
  });

  it("never connects to Postgres for a room kept in Durable Object storage", async () => {
    const tables = fakeTables();
    const store = createRoomStore({
      kind: "durable-object",
      storage: fakeStorage(),
      openTable: tables.open,
      onRemoteBehind,
    });

    await store.save("test-1", new Uint8Array([1]));

    expect(await store.load("test-1")).toEqual(new Uint8Array([1]));
    expect(await store.flush("test-1")).toBe(true);
    expect(tables.opened).toBe(0);
  });

  it("fails every load of a room whose storage fails on purpose", async () => {
    const store = createRoomStore({
      kind: "failing",
      storage: fakeStorage(),
      openTable: fakeTables().open,
      onRemoteBehind,
    });

    await expect(store.load("test-fail-1")).rejects.toThrow("test board");
  });
});
