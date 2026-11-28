import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DEMO_BOARD_ROW_ID } from "./demo-board";

describe("the demo board's row", () => {
  it("is the row the migration creates", () => {
    const migration = readFileSync(
      new URL("../drizzle/0001_demo_board.sql", import.meta.url),
      "utf8",
    );

    expect(migration).toContain(`'${DEMO_BOARD_ROW_ID}'`);
  });

  it("is a lower-case uuid, as Postgres prints it", () => {
    expect(DEMO_BOARD_ROW_ID).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
  });
});
