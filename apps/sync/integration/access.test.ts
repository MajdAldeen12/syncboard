import { randomUUID } from "node:crypto";
import { insertCard } from "@syncboard/core/board-doc";
import { initialOrders } from "@syncboard/core/ordering";
import {
  generateTicketKeys,
  importSigningKey,
  signTicket,
} from "@syncboard/core/ticket";
import { SYNC_CLOSE_CODES } from "@syncboard/core/sync-status";
import * as encoding from "lib0/encoding";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as syncProtocol from "y-protocols/sync";
import * as Y from "yjs";
import {
  WITHOUT_DATABASE,
  cleanUp,
  handshakeStatus,
  openBoard,
  openRaw,
  startSyncServer,
  tempDir,
  ticketFor,
  waitUntil,
  type BoardClient,
  type SyncServer,
} from "./helpers";

// Needs no database: every board stays in the room's own storage. Runs in CI.
const PORT = 8793;
const MESSAGE_SYNC = 0;

/** A board of this test's own, seeded by the server like the demo board. */
const newBoard = () => `test-access-${randomUUID().slice(0, 8)}`;

/** A card added to `base`'s document, as the Yjs update a client would send. */
function cardUpdate(base: Y.Doc, title: string): Uint8Array {
  const copy = new Y.Doc();
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(base));
  insertCard(copy, {
    id: `card-${randomUUID().slice(0, 8)}`,
    columnId: "seed-column-1",
    order: initialOrders(1)[0]!,
    title,
    createdBy: "integration-test",
    createdAt: Date.now(),
  });
  return Y.encodeStateAsUpdate(copy, Y.encodeStateVector(base));
}

/** The update framed as a sync message, both ways the protocol allows. */
function asMessages(update: Uint8Array): Uint8Array[] {
  const asUpdate = encoding.createEncoder();
  encoding.writeVarUint(asUpdate, MESSAGE_SYNC);
  syncProtocol.writeUpdate(asUpdate, update);

  const asStep2 = encoding.createEncoder();
  encoding.writeVarUint(asStep2, MESSAGE_SYNC);
  syncProtocol.writeSyncStep2(
    asStep2,
    (() => {
      const doc = new Y.Doc();
      Y.applyUpdate(doc, update);
      return doc;
    })(),
  );
  return [encoding.toUint8Array(asUpdate), encoding.toUint8Array(asStep2)];
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("who may connect to a board", () => {
  const storage = tempDir("access-storage");
  let server: SyncServer;
  const open: BoardClient[] = [];

  beforeAll(async () => {
    server = await startSyncServer({
      port: PORT,
      persistTo: storage,
      envFile: WITHOUT_DATABASE,
      allowTestBoards: true,
    });
  });

  afterAll(async () => {
    for (const client of open) client.close();
    await server?.stop();
    cleanUp(storage);
  });

  async function join(
    board: string,
    claims: Parameters<typeof openBoard>[2] = {},
  ): Promise<BoardClient> {
    const client = await openBoard(server.host, board, claims);
    open.push(client);
    return client;
  }

  it("lets in a valid ticket from an allowed page, and nothing else", async () => {
    const board = newBoard();
    const { host } = server;
    const stranger = await importSigningKey(
      (await generateTicketKeys()).privateKey,
    );

    expect(
      await handshakeStatus(host, board, { ticket: await ticketFor(board) }),
    ).toBe(101);

    // No ticket, a forged one, an expired one.
    expect(await handshakeStatus(host, board)).toBe(401);
    expect(await handshakeStatus(host, board, { ticket: "nonsense" })).toBe(
      401,
    );
    const forged = await signTicket(
      {
        sub: "intruder",
        board,
        gen: 1,
        role: "owner",
        name: "Intruder",
        color: "#dc2626",
      },
      stranger,
    );
    expect(await handshakeStatus(host, board, { ticket: forged })).toBe(401);
    const expired = await ticketFor(board, {}, Date.now() - 5 * 60_000);
    expect(await handshakeStatus(host, board, { ticket: expired })).toBe(401);

    // A ticket for another board.
    const elsewhere = await ticketFor(newBoard());
    expect(await handshakeStatus(host, board, { ticket: elsewhere })).toBe(403);

    // A good ticket from a page on another origin, or from no page at all.
    const ticket = await ticketFor(board);
    expect(
      await handshakeStatus(host, board, {
        ticket,
        origin: "https://evil.test",
      }),
    ).toBe(403);
    expect(await handshakeStatus(host, board, { ticket, origin: null })).toBe(
      403,
    );
  });

  it("drops every change a viewer sends, even from a client that ignores the rules", async () => {
    const board = newBoard();
    const editor = await join(board);

    const viewer = await openRaw(server.host, board, {
      ticket: await ticketFor(board, { role: "viewer", sub: "viewer-1" }),
    });
    await viewer.opened;
    for (const message of asMessages(
      cardUpdate(editor.doc, "Written by a viewer"),
    )) {
      viewer.socket.send(message);
    }

    // Proof that the same messages do change the board when an editor sends
    // them: otherwise the test could pass because the messages were wrong.
    const writer = await openRaw(server.host, board);
    await writer.opened;
    for (const message of asMessages(
      cardUpdate(editor.doc, "Written by an editor"),
    )) {
      writer.socket.send(message);
    }
    await waitUntil(
      () => editor.cardTitles().includes("Written by an editor"),
      15_000,
      "the editor's raw change to arrive",
    );
    await pause(1_000);
    expect(editor.cardTitles()).not.toContain("Written by a viewer");

    // Nor did the room keep it for anyone who joins later.
    const later = await join(board);
    expect(later.cardTitles()).toContain("Written by an editor");
    expect(later.cardTitles()).not.toContain("Written by a viewer");

    // The viewer is still connected: looking is allowed.
    expect(viewer.socket.readyState).toBe(WebSocket.OPEN);
    viewer.socket.close();
    writer.socket.close();
  });

  it("relays a viewer's presence, under the name on their ticket", async () => {
    const board = newBoard();
    const editor = await join(board);
    const viewer = await join(board, {
      role: "viewer",
      sub: "viewer-2",
      name: "Viewer Vic",
      color: "#15803d",
    });

    viewer.provider.awareness.setLocalState({
      user: { id: "owner-id", name: "The Owner", color: "#000000" },
      cursor: { over: "board", x: 12, y: 34 },
      editing: null,
      dragging: null,
    });

    const viewerId = viewer.provider.awareness.clientID;
    await waitUntil(
      () => editor.provider.awareness.getStates().get(viewerId)?.cursor != null,
      15_000,
      "the viewer's pointer to arrive",
    );
    expect(editor.provider.awareness.getStates().get(viewerId)).toMatchObject({
      user: { id: "viewer-2", name: "Viewer Vic", color: "#15803d" },
      cursor: { over: "board", x: 12, y: 34 },
    });
  });
});

describe("how long a connection may stay open", () => {
  const storage = tempDir("limit-storage");
  let server: SyncServer;

  beforeAll(async () => {
    server = await startSyncServer({
      port: PORT,
      persistTo: storage,
      envFile: WITHOUT_DATABASE,
      allowTestBoards: true,
      // Thirty minutes on a real server; a few seconds here.
      vars: { TEST_CONNECTION_LIMIT_MS: "4000" },
    });
  });

  afterAll(async () => {
    await server?.stop();
    cleanUp(storage);
  });

  it("closes a connection once its time is up, and the browser comes back with a new ticket", async () => {
    const board = newBoard();
    const idle = await openBoard(server.host, board);
    const busy = await openBoard(server.host, board);
    const closes: number[] = [];
    idle.provider.on("connection-close", (event: CloseEvent | null) => {
      if (event) closes.push(event.code);
    });

    // Someone keeps the room busy, so it notices the idle connection's age.
    let x = 0;
    const timer = setInterval(() => {
      busy.provider.awareness.setLocalStateField("cursor", {
        over: "board",
        x: (x += 1),
        y: 0,
      });
    }, 300);
    try {
      await waitUntil(
        () => closes.includes(SYNC_CLOSE_CODES.ticketRequired),
        20_000,
        "the idle connection to be closed",
      );

      // Both came back on fresh tickets and still share the board.
      await waitUntil(
        () => idle.provider.wsconnected && busy.provider.wsconnected,
        20_000,
        "both to reconnect",
      );
      insertCard(busy.doc, {
        id: "after-reconnect",
        columnId: "seed-column-1",
        order: initialOrders(1)[0]!,
        title: "After the reconnect",
        createdBy: "integration-test",
        createdAt: Date.now(),
      });
      await waitUntil(
        () => idle.cardTitles().includes("After the reconnect"),
        20_000,
        "the change to reach the reconnected client",
      );
    } finally {
      clearInterval(timer);
      idle.close();
      busy.close();
    }
  });
});
