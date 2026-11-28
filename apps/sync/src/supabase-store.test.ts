import { describe, expect, it } from "vitest";
import { supabaseSnapshotStore, type SnapshotTable } from "./supabase-store";
import { TimeoutError } from "./timeout";

const ROW = "0b8f5a0e-1c2d-4e3f-8a9b-0c1d2e3f4a5b";

/** A stand-in for the board_snapshots table, one connection per `open`. */
function fakeTable(
  behaviour: {
    read?: (rowId: string) => Promise<Uint8Array | null>;
    write?: (rowId: string, snapshot: Uint8Array) => Promise<void>;
  } = {},
) {
  const rows = new Map<string, Uint8Array>();
  const log: string[] = [];
  let opened = 0;
  const open = (): SnapshotTable => {
    const connection = ++opened;
    return {
      read: async (rowId) => {
        log.push(`read ${rowId} on ${connection}`);
        return behaviour.read
          ? behaviour.read(rowId)
          : (rows.get(rowId) ?? null);
      },
      write: async (rowId, snapshot) => {
        log.push(`write ${rowId} on ${connection}`);
        if (behaviour.write) return behaviour.write(rowId, snapshot);
        rows.set(rowId, snapshot);
      },
      close: async (abandon) => {
        log.push(`${abandon ? "abandon" : "close"} ${connection}`);
      },
    };
  };
  return {
    rows,
    log,
    store: supabaseSnapshotStore({
      open,
      rowIdFor: (room) => (room === "demo" ? ROW : null),
      loadTimeoutMs: 30,
      saveTimeoutMs: 30,
    }),
  };
}

const never = () => new Promise<never>(() => {});

describe("supabaseSnapshotStore", () => {
  it("reads the snapshot stored under the room's board row", async () => {
    const table = fakeTable();
    table.rows.set(ROW, new Uint8Array([1, 2]));

    expect(await table.store.load("demo")).toEqual(new Uint8Array([1, 2]));
    expect(table.log).toEqual([`read ${ROW} on 1`, "close 1"]);
  });

  it("has nothing for a board row without a snapshot", async () => {
    const table = fakeTable();

    expect(await table.store.load("demo")).toBeNull();
  });

  it("has nothing for a room with no board row, without connecting", async () => {
    const table = fakeTable();

    expect(await table.store.load("test-1")).toBeNull();
    expect(table.log).toEqual([]);
  });

  it("passes on a failed read and closes the connection", async () => {
    const failure = new Error("Tenant or user not found");
    const table = fakeTable({ read: () => Promise.reject(failure) });

    await expect(table.store.load("demo")).rejects.toBe(failure);
    expect(table.log).toEqual([`read ${ROW} on 1`, "close 1"]);
  });

  it("gives up on a read that takes too long and drops the connection", async () => {
    const table = fakeTable({ read: never });

    await expect(table.store.load("demo")).rejects.toBeInstanceOf(TimeoutError);
    expect(table.log).toEqual([`read ${ROW} on 1`, "abandon 1"]);
  });

  it("writes the snapshot under the room's board row, on a connection of its own", async () => {
    const table = fakeTable();

    await table.store.save("demo", new Uint8Array([5]));
    await table.store.save("demo", new Uint8Array([6]));

    expect(table.rows.get(ROW)).toEqual(new Uint8Array([6]));
    expect(table.log).toEqual([
      `write ${ROW} on 1`,
      "close 1",
      `write ${ROW} on 2`,
      "close 2",
    ]);
  });

  it("refuses to write a room with no board row, without connecting", async () => {
    const table = fakeTable();

    await expect(
      table.store.save("test-1", new Uint8Array([1])),
    ).rejects.toThrow("test-1");
    expect(table.log).toEqual([]);
  });

  it("gives up on a write that takes too long and drops the connection", async () => {
    const table = fakeTable({ write: never });

    await expect(
      table.store.save("demo", new Uint8Array([1])),
    ).rejects.toBeInstanceOf(TimeoutError);
    expect(table.log).toEqual([`write ${ROW} on 1`, "abandon 1"]);
  });
});
