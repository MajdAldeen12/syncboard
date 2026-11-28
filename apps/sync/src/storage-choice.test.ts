import { DEMO_BOARD_ROW_ID } from "@syncboard/db";
import { describe, expect, it } from "vitest";
import { boardRowIdFor, chooseStorage } from "./storage-choice";

describe("boardRowIdFor", () => {
  it("stores the demo room under the demo board's row", () => {
    expect(boardRowIdFor("demo")).toBe(DEMO_BOARD_ROW_ID);
  });

  it("stores a room named by a board id under that row", () => {
    const id = "0b8f5a0e-1c2d-4e3f-8a9b-0c1d2e3f4a5b";

    expect(boardRowIdFor(id)).toBe(id);
  });

  it("has no row for any other name, so nothing reaches Postgres", () => {
    for (const name of [
      "test-abc",
      "Demo",
      "0B8F5A0E-1C2D-4E3F-8A9B-0C1D2E3F4A5B",
      "0b8f5a0e-1c2d-4e3f-8a9b-0c1d2e3f4a5b-extra",
      "x' or '1'='1",
      "",
    ]) {
      expect(boardRowIdFor(name), name).toBeNull();
    }
  });
});

describe("chooseStorage", () => {
  const withDatabase = { allowTestBoards: true, databaseConfigured: true };

  it("writes the demo board through to Supabase when a database is configured", () => {
    expect(chooseStorage("demo", withDatabase)).toBe("write-through");
  });

  it("keeps boards in Durable Object storage only when no database is configured", () => {
    expect(
      chooseStorage("demo", {
        allowTestBoards: true,
        databaseConfigured: false,
      }),
    ).toBe("durable-object");
  });

  it("never sends test boards to Supabase", () => {
    expect(chooseStorage("test-123", withDatabase)).toBe("durable-object");
    expect(chooseStorage("test-large-1", withDatabase)).toBe("durable-object");
  });

  it("fails on purpose for test-fail boards, and only when test boards are on", () => {
    expect(chooseStorage("test-fail-1", withDatabase)).toBe("failing");
    expect(
      chooseStorage("test-fail-1", {
        allowTestBoards: false,
        databaseConfigured: true,
      }),
    ).toBe("write-through");
  });
});
