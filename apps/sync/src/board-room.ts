import { SYNC_CLOSE_CODES } from "@syncboard/core/sync-status";
import type { Connection, ConnectionContext, WSMessage } from "partyserver";
import { YServer } from "y-partyserver";
import * as Y from "yjs";
import {
  ACCESS_HEADER,
  accessFromHeader,
  connectionExpired,
  connectionLimitMs,
  mayEdit,
  readAccess,
  type RoomAccess,
} from "./access";
import {
  acceptPresence,
  decodeAwarenessMessage,
  departure,
  encodeAwarenessMessage,
  readMemory,
  roster,
  stampUser,
  type PresenceMemory,
} from "./presence-relay";
import { loadBoard } from "./room-load";
import { createRoomStore, postgresTable } from "./room-store";
import { seedFor, type TestBoardOptions } from "./seed";
import { chooseStorage } from "./storage-choice";
import { redact } from "./timeout";
import { retryDelayMs, type RoomStore } from "./write-through-store";

/** Why this room is turning connections away. */
interface Refusal {
  readonly code: number;
  readonly reason: string;
  /** Storage may come back; a missing board will not appear by itself. */
  readonly retry: boolean;
}

/** How long to wait before asking storage again after it failed. */
const RETRY_LOAD_AFTER_MS = 5_000;

/** How often, at most, every connection is checked for its age. */
const SWEEP_EVERY_MS = 60_000;

/**
 * What the room keeps with a connection. It lives in the WebSocket's
 * attachment, so it is still there after the room has hibernated.
 * y-partyserver keeps a key of its own in the same object.
 */
interface ConnectionMemory {
  readonly presence?: PresenceMemory | null;
  /** Who is on the connection, from their ticket. */
  readonly access?: RoomAccess | null;
  /** When the connection opened, in milliseconds since the epoch. */
  readonly since?: number;
}

function memoryOf(connection: Connection): ConnectionMemory | null {
  return connection.state as ConnectionMemory | null;
}

function presenceOf(connection: Connection): PresenceMemory | null {
  return readMemory(memoryOf(connection)?.presence);
}

function accessOf(connection: Connection): RoomAccess | null {
  return readAccess(memoryOf(connection)?.access);
}

function sinceOf(connection: Connection): number {
  const since = memoryOf(connection)?.since;
  return typeof since === "number" ? since : Number.NaN;
}

function bytesOf(message: Exclude<WSMessage, string>): Uint8Array {
  return message instanceof ArrayBuffer
    ? new Uint8Array(message)
    : new Uint8Array(message.buffer, message.byteOffset, message.byteLength);
}

/**
 * One board. Relays Yjs updates between the people on it and keeps the
 * document in storage.
 *
 * The room hibernates: about ten seconds after the last message it is
 * dropped from memory while its WebSockets stay open, and it is constructed
 * again, and `onLoad` run again, when the next message arrives. See
 * docs/decisions/0001-durable-object-hibernation.md.
 *
 * Presence (who is here, their cursors) is relayed by this class, not by
 * y-partyserver, because it has to survive that. See presence-relay.ts and
 * docs/decisions/0002-presence-and-hibernation.md.
 */
export class BoardRoom extends YServer<Env> {
  static override options = { hibernate: true };

  #refusal: Refusal | null = null;
  #lastLoadAttempt = 0;
  #lastSweep = 0;

  get #testBoards(): TestBoardOptions {
    return { allowTestBoards: this.env.ALLOW_TEST_BOARDS === "1" };
  }

  /** Thirty minutes; shorter only on a test server that asks for it. */
  get #connectionLimitMs(): number {
    return connectionLimitMs({
      ...this.#testBoards,
      testLimit: (this.env as { TEST_CONNECTION_LIMIT_MS?: unknown })
        .TEST_CONNECTION_LIMIT_MS,
    });
  }

  /**
   * The Supabase connection string, if the server was given one (locally,
   * in apps/sync/.dev.vars). Read through a cast because `wrangler types`
   * only knows about it on machines that have the file.
   */
  get #databaseUrl(): string | undefined {
    const url = (this.env as { DATABASE_URL?: unknown }).DATABASE_URL;
    return typeof url === "string" && url !== "" ? url : undefined;
  }

  #roomStore: RoomStore | null = null;

  /**
   * Made once per instance: the write-through store keeps the order of its
   * writes to Supabase in memory.
   */
  get #store(): RoomStore {
    this.#roomStore ??= createRoomStore({
      kind: chooseStorage(this.name, {
        ...this.#testBoards,
        databaseConfigured: this.#databaseUrl !== undefined,
      }),
      storage: this.ctx.storage,
      openTable: () => postgresTable(this.#databaseUrl!),
      onRemoteBehind: (error, attempts) =>
        this.#supabaseBehind(error, attempts),
    });
    return this.#roomStore;
  }

  /**
   * A write to Supabase failed. The change is safe in the room's own
   * storage; an alarm tries Supabase again later, even if nobody edits the
   * board again. Alarms survive hibernation and restarts.
   */
  async #supabaseBehind(error: unknown, attempts: number): Promise<void> {
    const delay = retryDelayMs(attempts);
    console.error(
      `Board ${this.name}: could not write to Supabase (${attempts} in a row). ` +
        `Kept in the room's storage; trying again in ${delay / 1000} s. ` +
        this.#describe(error),
    );
    await this.ctx.storage.setAlarm(Date.now() + delay);
  }

  override async onAlarm(): Promise<void> {
    // A failure here reports itself again and sets the next alarm.
    await this.#store.flush(this.name);
  }

  /** An error as one line, without the connection string or password. */
  #describe(error: unknown): string {
    const text =
      error instanceof Error
        ? `${error.name}: ${error.message}${"code" in error ? ` (${String(error.code)})` : ""}`
        : String(error);
    return redact(text, this.#databaseUrl);
  }

  override async onLoad(): Promise<void> {
    this.#lastLoadAttempt = Date.now();
    const result = await loadBoard(this.#store, this.name, (boardId) =>
      seedFor(boardId, this.#testBoards),
    );

    switch (result.kind) {
      case "ready":
        Y.applyUpdate(this.document, result.snapshot);
        this.#refusal = null;
        return;
      case "not-found":
        this.#refusal = {
          code: SYNC_CLOSE_CODES.boardNotFound,
          reason: "board not found",
          retry: false,
        };
        return;
      case "unavailable":
        console.error(
          `Board ${this.name}: storage unavailable. ${this.#describe(result.error)}`,
        );
        this.#refusal = {
          code: SYNC_CLOSE_CODES.storageUnavailable,
          reason: "storage unavailable",
          retry: true,
        };
        return;
    }
  }

  override async onStart(): Promise<void> {
    await super.onStart();

    // After a wake-up, sockets from before hibernation are still attached.
    // If the document could not be loaded they must not stay connected to an
    // empty one.
    if (this.#refusal) {
      for (const connection of this.getConnections()) {
        connection.close(this.#refusal.code, this.#refusal.reason);
      }
    }
  }

  override async onConnect(
    connection: Connection,
    ctx: ConnectionContext,
  ): Promise<void> {
    // A room that failed to load stays in memory while people keep trying to
    // connect, so it would never be constructed afresh. Ask storage again
    // once enough time has passed.
    if (
      this.#refusal?.retry &&
      Date.now() - this.#lastLoadAttempt >= RETRY_LOAD_AFTER_MS
    ) {
      await this.onLoad();
    }

    if (this.#refusal) {
      connection.close(this.#refusal.code, this.#refusal.reason);
      return;
    }

    // The Worker checked the ticket and put what it says in this header.
    // A request without it did not come through the Worker's check.
    const access = accessFromHeader(ctx.request.headers.get(ACCESS_HEADER));
    if (access === null) {
      connection.close(SYNC_CLOSE_CODES.ticketRequired, "ticket required");
      return;
    }
    connection.setState((previous: unknown) => ({
      ...(previous as ConnectionMemory | null),
      access,
      since: Date.now(),
    }));
    this.#closeExpiredConnections();

    await super.onConnect(connection, ctx);

    // Tell the newcomer who is already here. What each person last said is
    // kept with their connection, so this works after a wake-up too.
    const present = roster(this.#others(connection).map(presenceOf));
    if (present.length > 0) {
      this.#send(connection, encodeAwarenessMessage(present));
    }
  }

  override onMessage(
    connection: Connection,
    message: WSMessage,
  ): void | Promise<void> {
    const access = accessOf(connection);
    if (
      access === null ||
      connectionExpired(
        sinceOf(connection),
        Date.now(),
        this.#connectionLimitMs,
      )
    ) {
      // Its ticket no longer covers it. The browser reconnects with a new one.
      connection.close(SYNC_CLOSE_CODES.ticketRequired, "ticket required");
      return;
    }
    this.#closeExpiredConnections();

    const entries =
      typeof message === "string"
        ? null
        : decodeAwarenessMessage(bytesOf(message));
    // Not presence: the document, which y-partyserver handles. It asks
    // isReadOnly first and drops a viewer's changes.
    if (entries === null) return super.onMessage(connection, message);

    // Whether the connection may change the document is not asked here.
    // Someone who may only look at a board is still on it. Who they are is
    // taken from their ticket, not from what their browser says.
    const stamped = stampUser(entries, {
      id: access.userId,
      name: access.name,
      color: access.color,
    });
    const { memory, relay } = acceptPresence(presenceOf(connection), stamped);
    if (relay.length === 0) return;

    connection.setState((previous: unknown) => ({
      ...(previous as ConnectionMemory | null),
      presence: memory,
    }));
    const passedOn = encodeAwarenessMessage(relay);
    for (const other of this.#others(connection)) this.#send(other, passedOn);
  }

  override onClose(
    connection: Connection,
    code: number,
    reason: string,
    wasClean: boolean,
  ): void | Promise<void> {
    // However the connection ended, a closed tab included, the others are
    // told at once. Nothing else would tell them: no client repeats its
    // presence on a timer, so that an idle board can stay asleep.
    const gone = departure(presenceOf(connection));
    if (gone) {
      const goodbye = encodeAwarenessMessage([gone]);
      for (const other of this.#others(connection)) this.#send(other, goodbye);
    }
    return super.onClose(connection, code, reason, wasClean);
  }

  /**
   * Closes every connection that has been open for longer than a ticket
   * covers, at most once a minute. Their browsers reconnect with fresh
   * tickets, so a changed role or a removed member takes effect within that
   * time. A connection that sends something is checked on every message.
   */
  #closeExpiredConnections(): void {
    const now = Date.now();
    const limit = this.#connectionLimitMs;
    if (now - this.#lastSweep < Math.min(SWEEP_EVERY_MS, limit / 2)) return;
    this.#lastSweep = now;
    for (const connection of this.getConnections()) {
      if (connectionExpired(sinceOf(connection), now, limit)) {
        connection.close(SYNC_CLOSE_CODES.ticketRequired, "ticket required");
      }
    }
  }

  #others(connection: Connection): Connection[] {
    return [...this.getConnections()].filter(
      (other) => other.id !== connection.id,
    );
  }

  #send(connection: Connection, message: Uint8Array): void {
    try {
      connection.send(message);
    } catch {
      // The socket is closing. Its own close will tidy up.
    }
  }

  /**
   * Whether y-partyserver must drop what this connection sends to the
   * document. Viewers may only look, and while the room is refusing
   * connections nothing may change its document.
   */
  override isReadOnly(connection: Connection): boolean {
    return this.#refusal !== null || !mayEdit(accessOf(connection));
  }

  override async onSave(): Promise<void> {
    // Never save after a failed load: the document in memory is not the board.
    if (this.#refusal) return;

    await this.#store.save(this.name, Y.encodeStateAsUpdate(this.document));
  }
}
