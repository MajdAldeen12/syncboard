import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, test, type Page } from "@playwright/test";
import {
  addCard,
  boardUrl,
  card,
  newBoardId,
  openBoard,
  ownName,
  syncIndicator,
} from "./helpers";
import { SYNC_HOST, WEB_ORIGIN } from "./ports";

const GUEST_COOKIE = "syncboard_guest";
const TICKETS = "**/api/demo/ticket";

/** A ticket from the web app, asked for by the page as the app asks. */
function ticketFromPage(page: Page, boardId: string): Promise<string> {
  return page.evaluate(async (board) => {
    const response = await fetch("/api/demo/ticket", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ board }),
    });
    return ((await response.json()) as { ticket: string }).ticket;
  }, boardId);
}

/**
 * Opens a WebSocket from the page and reports whether the server let it
 * through ("open") or refused the handshake ("refused").
 */
function socketFrom(
  page: Page,
  boardId: string,
  ticket: string | null,
): Promise<"open" | "refused"> {
  return page.evaluate(
    ({ host, board, ticket }) =>
      new Promise<"open" | "refused">((resolve) => {
        const query = ticket ? `?ticket=${encodeURIComponent(ticket)}` : "";
        const socket = new WebSocket(
          `ws://${host}/parties/board/${board}${query}`,
        );
        socket.onopen = () => {
          resolve("open");
          socket.close();
        };
        socket.onclose = () => resolve("refused");
      }),
    { host: SYNC_HOST, board: boardId, ticket },
  );
}

test.describe("guests", () => {
  test("are made up by the web app, kept in a signed cookie, and the same on a return visit", async ({
    page,
    context,
  }) => {
    await openBoard(page);
    const name = await ownName(page);

    const cookie = (await context.cookies()).find(
      (each) => each.name === GUEST_COOKIE,
    );
    expect(cookie?.httpOnly).toBe(true);
    expect(cookie?.sameSite).toBe("Lax");

    await openBoard(page);
    expect(await ownName(page)).toBe(name);
  });

  test("whose cookie was tampered with start again as someone new", async ({
    page,
    context,
  }) => {
    await openBoard(page);
    const cookie = (await context.cookies()).find(
      (each) => each.name === GUEST_COOKIE,
    )!;
    const [header, payload, signature] = cookie.value.split(".");
    // A well-formed guest of the person's own choosing, under the old
    // signature: only the signature check can refuse it.
    const original = JSON.parse(
      Buffer.from(payload!, "base64url").toString("utf8"),
    ) as Record<string, unknown>;
    const claims = Buffer.from(
      JSON.stringify({
        ...original,
        sub: "guest-chosen",
        name: "Board Owner",
        color: "#000000",
      }),
    ).toString("base64url");
    await context.addCookies([
      { ...cookie, value: `${header}.${claims}.${signature}` },
    ]);
    // The access this browser remembers is cleared too, so that the page asks
    // the web app before it shows anyone.
    await page.evaluate(() => localStorage.clear());

    await openBoard(page);
    expect(await ownName(page)).not.toBe("Board Owner");
  });
});

test.describe("the sync server", () => {
  test("refuses a connection without a ticket, or with one for another board", async ({
    page,
  }) => {
    const boardId = newBoardId();
    await openBoard(page, boardId);

    expect(await socketFrom(page, boardId, null)).toBe("refused");
    const elsewhere = await ticketFromPage(page, newBoardId());
    expect(await socketFrom(page, boardId, elsewhere)).toBe("refused");
    // The same kind of ticket, for this board, gets in.
    const ticket = await ticketFromPage(page, boardId);
    expect(await socketFrom(page, boardId, ticket)).toBe("open");
  });

  test("refuses a page on another origin, even with a valid ticket", async ({
    page,
    request,
  }) => {
    const boardId = newBoardId();
    const response = await request.post(`${WEB_ORIGIN}/api/demo/ticket`, {
      data: { board: boardId },
    });
    const { ticket } = (await response.json()) as { ticket: string };

    // A page somewhere else that tries to use the board's sync server. It is
    // served from this machine, on another port: Chrome stops a page from a
    // public address (or one Playwright made up) from reaching a local one
    // by itself, and the test would then pass whatever the server did.
    const elsewhere = createServer((_request, response) => {
      response.setHeader("content-type", "text/html");
      response.end("<p>Elsewhere</p>");
    });
    await new Promise<void>((resolve) =>
      elsewhere.listen(0, "127.0.0.1", resolve),
    );
    const { port } = elsewhere.address() as AddressInfo;
    try {
      await page.goto(`http://127.0.0.1:${port}/`);
      expect(await socketFrom(page, boardId, ticket)).toBe("refused");
    } finally {
      elsewhere.close();
    }

    await page.goto(boardUrl(boardId));
    expect(await socketFrom(page, boardId, ticket)).toBe("open");
  });
});

test.describe("asking for a ticket", () => {
  test("a board the web app refuses is shown as not found, and nothing connects", async ({
    page,
  }) => {
    let sockets = 0;
    page.on("websocket", () => sockets++);
    await page.route(TICKETS, (route) =>
      route.fulfill({ status: 404, json: { error: "not-found" } }),
    );
    await page.goto(boardUrl(newBoardId()));

    await expect(
      page.locator('[data-board-state="unavailable"]'),
    ).toHaveAttribute("data-reason", "board-not-found");
    expect(sockets).toBe(0);
  });

  test("the board still opens from this device when the web app cannot be asked", async ({
    page,
  }) => {
    const boardId = newBoardId();
    await openBoard(page, boardId);
    await addCard(page, "Done", "Kept while the web app is away");
    await expect(card(page, "Kept while the web app is away")).toBeVisible();

    await page.route(TICKETS, (route) => route.abort());
    await page.reload();

    await expect(card(page, "Kept while the web app is away")).toBeVisible();
    await expect(syncIndicator(page)).toHaveAttribute(
      "data-sync-status",
      "offline",
    );

    // Back again: it reconnects by itself.
    await page.unroute(TICKETS);
    await expect(syncIndicator(page)).toHaveAttribute(
      "data-sync-status",
      "synced",
      { timeout: 20_000 },
    );
  });
});
