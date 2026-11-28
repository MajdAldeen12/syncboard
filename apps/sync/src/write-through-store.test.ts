import { describe, expect, it } from "vitest";
import {
  MAX_SNAPSHOT_BYTES,
  SnapshotTooLargeError,
  type KeyValueStorage,
} from "./durable-object-store";
import { loadBoard, type SnapshotStore } from "./room-load";
import { retryDelayMs, writeThroughStore } from "./write-through-store";

function fakeStorage(): KeyValueStorage & { data: Map<string, unknown> } {
  const data = new Map<string, unknown>();
  return {
    data,
    get: async <T>(key: string) => data.get(key) as T | undefined,
    put: async (key: string, value: unknown) => {
      data.set(key, value);
    },
    delete: async (key: string) => data.delete(key),
  };
}

/** Supabase as seen by the store: what it holds, and whether it is up. */
function fakeRemote() {
  const rows = new Map<string, Uint8Array>();
  const remote = {
    rows,
    down: false as boolean | Error,
    loads: 0,
    saves: [] as Uint8Array[],
    /** Holds the next save until `release` is called. */
    hold: null as Promise<void> | null,
    store: {
      load: async (boardId: string) => {
        remote.loads++;
        if (remote.down) throw failure(remote.down);
        return rows.get(boardId) ?? null;
      },
      save: async (boardId: string, snapshot: Uint8Array) => {
        const hold = remote.hold;
        remote.hold = null;
        if (hold) await hold;
        if (remote.down) throw failure(remote.down);
        remote.saves.push(snapshot);
        rows.set(boardId, snapshot);
      },
    } satisfies SnapshotStore,
  };
  return remote;
}

function failure(down: true | Error): Error {
  return down === true ? new Error("Supabase is down") : down;
}

function setUp() {
  const storage = fakeStorage();
  const remote = fakeRemote();
  const behind: { error: unknown; attempts: number }[] = [];
  const store = writeThroughStore({
    storage,
    remote: remote.store,
    onRemoteBehind: (error, attempts) => {
      behind.push({ error, attempts });
    },
  });
  /** A second store over the same storage: the room after a wake-up. */
  const reopen = () =>
    writeThroughStore({
      storage,
      remote: remote.store,
      onRemoteBehind: (error, attempts) => {
        behind.push({ error, attempts });
      },
    });
  return { storage, remote, behind, store, reopen };
}

const A = new Uint8Array([1]);
const B = new Uint8Array([2]);
const C = new Uint8Array([3]);

describe("writeThroughStore: loading", () => {
  it("serves the working copy without asking Supabase", async () => {
    const { store, remote } = setUp();
    await store.save("demo", A);
    remote.rows.set("demo", B);

    expect(await store.load("demo")).toEqual(A);
    expect(remote.loads).toBe(0);
  });

  it("serves the working copy while Supabase is down", async () => {
    const { store, remote } = setUp();
    await store.save("demo", A);
    remote.down = true;

    expect(await store.load("demo")).toEqual(A);
  });

  it("restores a board from Supabase when there is no working copy, and keeps it", async () => {
    const { remote, reopen } = setUp();
    remote.rows.set("demo", B);

    expect(await reopen().load("demo")).toEqual(B);
    remote.rows.set("demo", C);
    expect(await reopen().load("demo")).toEqual(B);
    expect(remote.loads).toBe(1);
  });

  it("has nothing when neither has the board", async () => {
    const { store } = setUp();

    expect(await store.load("demo")).toBeNull();
  });

  it("fails, writing nothing, when there is no working copy and Supabase is down", async () => {
    const { store, remote, storage } = setUp();
    const down = new Error("connection refused");
    remote.down = down;

    await expect(store.load("demo")).rejects.toBe(down);
    expect(storage.data.size).toBe(0);
  });
});

describe("writeThroughStore: with loadBoard", () => {
  const seed = () => C;

  it("never seeds over a board Supabase has but cannot give", async () => {
    const { store, remote } = setUp();
    remote.rows.set("demo", B);
    remote.down = true;

    const result = await loadBoard(store, "demo", seed);

    expect(result.kind).toBe("unavailable");
    expect(remote.saves).toEqual([]);
  });

  it("stores a new board's seed in both places before serving it", async () => {
    const { store, remote, storage } = setUp();

    const result = await loadBoard(store, "demo", seed);

    expect(result).toEqual({ kind: "ready", snapshot: C, seeded: true });
    expect(remote.rows.get("demo")).toEqual(C);
    expect(storage.data.size).toBeGreaterThan(0);
  });
});

describe("writeThroughStore: saving", () => {
  it("writes the working copy and then Supabase", async () => {
    const { store, remote } = setUp();

    await store.save("demo", A);

    expect(remote.rows.get("demo")).toEqual(A);
    expect(await store.load("demo")).toEqual(A);
  });

  it("keeps the working copy and reports Supabase behind when its write fails", async () => {
    const { store, remote, behind, reopen } = setUp();
    const down = new Error("timeout");
    remote.down = down;

    await expect(store.save("demo", A)).resolves.toBeUndefined();

    expect(await reopen().load("demo")).toEqual(A);
    expect(behind).toEqual([{ error: down, attempts: 1 }]);
  });

  it("counts failed attempts across saves and wake-ups", async () => {
    const { store, remote, behind, reopen } = setUp();
    remote.down = true;

    await store.save("demo", A);
    await reopen().save("demo", B);

    expect(behind.map((b) => b.attempts)).toEqual([1, 2]);
  });

  it("is no longer behind once a later save reaches Supabase", async () => {
    const { store, remote, behind } = setUp();
    remote.down = true;
    await store.save("demo", A);
    remote.down = false;
    await store.save("demo", B);
    remote.down = true;

    await store.save("demo", C);

    expect(behind.map((b) => b.attempts)).toEqual([1, 1]);
  });

  it("refuses a snapshot too large for the working copy and writes neither", async () => {
    const { store, remote } = setUp();

    await expect(
      store.save("demo", new Uint8Array(MAX_SNAPSHOT_BYTES + 1)),
    ).rejects.toBeInstanceOf(SnapshotTooLargeError);
    expect(remote.saves).toEqual([]);
  });

  it("sends saves to Supabase one at a time, in order", async () => {
    const { store, remote } = setUp();
    let release!: () => void;
    remote.hold = new Promise((resolve) => (release = resolve));

    const first = store.save("demo", A);
    const second = store.save("demo", B);
    await new Promise((resolve) => setTimeout(resolve, 10));
    release();
    await Promise.all([first, second]);

    expect(remote.saves).toEqual([A, B]);
    expect(remote.rows.get("demo")).toEqual(B);
  });
});

describe("writeThroughStore: catching up", () => {
  it("does nothing when Supabase is not behind", async () => {
    const { store, remote } = setUp();
    await store.save("demo", A);

    expect(await store.flush("demo")).toBe(true);
    expect(remote.saves).toEqual([A]);
  });

  it("sends the working copy when Supabase is behind", async () => {
    const { store, remote, reopen } = setUp();
    remote.down = true;
    await store.save("demo", A);
    remote.down = false;

    expect(await reopen().flush("demo")).toBe(true);
    expect(remote.rows.get("demo")).toEqual(A);
    expect(await reopen().flush("demo")).toBe(true);
    expect(remote.saves).toEqual([A]);
  });

  it("reports another failed attempt when Supabase is still down", async () => {
    const { store, remote, behind } = setUp();
    remote.down = true;
    await store.save("demo", A);

    expect(await store.flush("demo")).toBe(false);
    expect(behind.map((b) => b.attempts)).toEqual([1, 2]);
  });
});

describe("retryDelayMs", () => {
  it("doubles from 30 seconds and stops at an hour", () => {
    expect([1, 2, 3, 4].map(retryDelayMs)).toEqual([
      30_000, 60_000, 120_000, 240_000,
    ]);
    expect(retryDelayMs(8)).toBe(3_600_000);
    expect(retryDelayMs(50)).toBe(3_600_000);
  });
});
