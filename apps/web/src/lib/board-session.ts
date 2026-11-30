import type { BoardStore } from "@syncboard/core/board";
import { boardRoots, createYjsBoardStore } from "@syncboard/core/board-doc";
import {
  createPresenceStore,
  ownChanges,
  parseUser,
  type PresenceStore,
  type PresenceUser,
  type ThrottleClock,
} from "@syncboard/core/presence";
import {
  createStallDetector,
  refusalFromCloseCode,
  syncStatus,
  type SyncSignals,
  type SyncStatus,
} from "@syncboard/core/sync-status";
import { IndexeddbPersistence } from "y-indexeddb";
import YProvider from "y-partyserver/provider";
import * as Y from "yjs";
import {
  AccessRefusedError,
  type GrantSource,
  type TicketGrant,
} from "./ticket-grant";

/** How long a connection attempt may take before it is abandoned and retried. */
const HANDSHAKE_TIMEOUT_MS = 8_000;

/**
 * How long a ticket is used again for further connection attempts. Tickets
 * last a minute; while the sync server is away the provider retries every
 * few seconds, and need not ask the web app each time.
 */
const TICKET_REUSE_MS = 30_000;

/** The longest wait between attempts to get a ticket for a first connection. */
const MAX_GRANT_RETRY_MS = 10_000;

/**
 * What this browser last learned about joining a board: the document
 * generation and who it is there. Kept so that the board opens from this
 * device's copy at once, offline included, before the web app is asked.
 */
interface KnownAccess {
  readonly generation: number;
  readonly user: PresenceUser;
}

const accessKey = (boardId: string) => `syncboard:access:${boardId}`;

function recallAccess(boardId: string): KnownAccess | null {
  try {
    const value: unknown = JSON.parse(
      window.localStorage.getItem(accessKey(boardId)) ?? "null",
    );
    if (typeof value !== "object" || value === null) return null;
    const { generation, user } = value as Record<string, unknown>;
    const person = parseUser(user);
    if (
      person === null ||
      typeof generation !== "number" ||
      !Number.isSafeInteger(generation) ||
      generation < 1
    ) {
      return null;
    }
    return { generation, user: person };
  } catch {
    return null;
  }
}

function rememberAccess(boardId: string, grant: TicketGrant): void {
  try {
    const known: KnownAccess = {
      generation: grant.generation,
      user: grant.user,
    };
    window.localStorage.setItem(accessKey(boardId), JSON.stringify(known));
  } catch {
    // Storage is blocked. The next visit asks the web app first.
  }
}

const sameUser = (a: PresenceUser, b: PresenceUser) =>
  a.id === b.id && a.name === b.name && a.color === b.color;

/** Real time, for the limit on how often presence is sent. */
const BROWSER_CLOCK: ThrottleClock = {
  now: () => performance.now(),
  setTimer: (run, ms) => setTimeout(run, ms),
  clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

const NOT_CONNECTED: SyncSignals = {
  hasContent: false,
  connected: false,
  synced: false,
  unsentChanges: false,
  connectionFailed: false,
  refusal: null,
};

/** One board in this tab: its document, its store, and how it is doing. */
export interface BoardSession {
  readonly boardId: string;
  readonly store: BoardStore;
  /** Who else is on the board, and what this tab tells them about itself. */
  readonly presence: PresenceStore;
  getStatus(): SyncStatus;
  subscribeStatus(listener: () => void): () => void;
  /**
   * Opens this device's saved copy and the connection to the sync server.
   * `grants` is asked for a ticket before each connection; it also says who
   * this browser is on the board and which generation of the document is
   * current. Returns a function that closes everything. The document itself
   * is kept, so connecting again carries on from where it was.
   */
  connect(host: string, grants: GrantSource): () => void;
}

/**
 * Creates the board's document and store. Nothing is read or sent until
 * `connect` is called, so this is safe to call while rendering.
 *
 * The document starts empty. Its content comes from this device's saved copy
 * or from the server, never from a seed written in the browser: two devices
 * that each wrote their own starting content could not be merged.
 */
export function createBoardSession(boardId: string): BoardSession {
  const doc = new Y.Doc();
  const store = createYjsBoardStore(doc);
  const presence = createPresenceStore(BROWSER_CLOCK);
  const listeners = new Set<() => void>();

  let signals = NOT_CONNECTED;
  let status = syncStatus(signals);

  function update(change: Partial<SyncSignals>): void {
    signals = { ...signals, ...change };
    const next = syncStatus(signals);
    // Statuses are small plain objects; compare them by value.
    if (JSON.stringify(next) === JSON.stringify(status)) return;
    status = next;
    for (const listener of [...listeners]) listener();
  }

  /**
   * Opens this device's copy of the board's current generation and the
   * connection to the sync server, and joins the board as `known.user`.
   * Returns a function that closes both.
   */
  function openBoard(
    host: string,
    known: KnownAccess,
    access: {
      grant: () => Promise<TicketGrant>;
      refuse: () => void;
      watchUser: (listener: (user: PresenceUser) => void) => void;
    },
  ): () => void {
    // This device's copy. It is what makes the board open instantly on a
    // return visit and keeps edits made while offline. One per generation:
    // a board that was started afresh does not merge an old copy back in.
    const saved = new IndexeddbPersistence(
      `syncboard:board:${boardId}:${known.generation}`,
      doc,
    );
    let gaveUp = false;
    // The provider also talks to other tabs of this browser directly, so
    // tabs stay in step with each other even while the server is away.
    // Every connection, the first and each reconnect, asks for a ticket.
    const provider = new YProvider(host, boardId, doc, {
      party: "board",
      connect: false,
      params: async () => {
        try {
          return { ticket: (await access.grant()).ticket };
        } catch (error) {
          if (error instanceof AccessRefusedError) {
            gaveUp = true;
            provider.disconnect();
            access.refuse();
          }
          throw error;
        }
      },
    });

    // The provider retries a connection that opened and closed, but not a
    // first attempt that never got a ticket. That one is retried here.
    let dialAttempts = 0;
    let dialRetry: ReturnType<typeof setTimeout> | undefined;
    const dial = () => {
      clearTimeout(dialRetry);
      if (gaveUp || !navigator.onLine) return;
      provider.connect().then(
        () => {
          dialAttempts = 0;
        },
        () => {
          if (gaveUp) return;
          update({ connectionFailed: true });
          dialAttempts += 1;
          dialRetry = setTimeout(
            dial,
            Math.min(2 ** dialAttempts * 500, MAX_GRANT_RETRY_MS),
          );
        },
      );
    };
    if (navigator.onLine) dial();
    else update({ connectionFailed: true });

    // Presence travels through the provider's awareness. Left alone, the
    // provider sends out every awareness change it sees, including other
    // people's states it has just received, so each cursor move came back
    // to the server once from every other tab on the board. Only what this
    // tab says about itself goes out. Measured in
    // docs/decisions/0002-presence-and-hibernation.md.
    const awareness = provider.awareness;
    const sendEveryChange = provider._awarenessUpdateHandler;
    const sendOwnChanges: typeof sendEveryChange = (changes, origin) => {
      const own = ownChanges(changes, awareness.clientID);
      if (own) sendEveryChange(own, origin);
    };
    awareness.off("change", sendEveryChange);
    awareness.on("change", sendOwnChanges);
    let user = known.user;
    let leave = presence.attach(awareness, user);
    access.watchUser((next) => {
      if (sameUser(next, user)) return;
      user = next;
      leave = presence.attach(awareness, user);
    });

    // The provider only learns that a connection is dead when the socket
    // closes, which can take a long time after the network has gone. The
    // browser usually knows sooner, so take its word: hang up when it says
    // offline and dial again when it says online.
    const onOffline = () => {
      clearTimeout(dialRetry);
      update({ connected: false, synced: false, connectionFailed: true });
      provider.disconnect();
    };
    const onOnline = () => dial();
    window.addEventListener("offline", onOffline);
    window.addEventListener("online", onOnline);

    // A WebSocket has no connect timeout. Abandon a handshake that hangs;
    // closing the socket makes the provider try again.
    const stalled = createStallDetector(HANDSHAKE_TIMEOUT_MS);
    const watchdog = setInterval(() => {
      if (stalled(provider.wsconnecting, Date.now())) provider.ws?.close();
    }, 1_000);

    const refreshContent = () =>
      update({ hasContent: boardRoots(doc).meta.size > 0 });

    const onDocUpdate = (_update: Uint8Array, origin: unknown) => {
      refreshContent();
      const madeHere = origin !== provider && origin !== saved;
      // Goes by this session's own view of the connection. The provider's
      // flag only changes once the socket has finished closing, which can
      // be well after the browser has gone offline.
      if (madeHere && !signals.connected) update({ unsentChanges: true });
    };

    doc.on("update", onDocUpdate);
    void saved.whenSynced.then(refreshContent);

    provider.on("status", (event: { status: string }) => {
      if (event.status === "connected") {
        update({ connected: true });
      } else if (event.status === "disconnected") {
        update({ connected: false, synced: false });
      }
    });

    provider.on("sync", (synced: boolean) => {
      // Only a completed sync counts as the connection working. A server
      // that refuses a board first accepts the socket and then closes it.
      update(
        synced
          ? {
              synced: true,
              unsentChanges: false,
              connectionFailed: false,
              refusal: null,
            }
          : { synced: false },
      );
    });

    provider.on("connection-close", (event: CloseEvent | null) => {
      const refusal = event ? refusalFromCloseCode(event.code) : null;
      update({
        connected: false,
        synced: false,
        connectionFailed: true,
        refusal,
      });
      // The provider retries on its own, which is right when the server or
      // its storage is briefly away. A board that does not exist will not
      // appear by being asked for again.
      if (refusal === "board-not-found") {
        gaveUp = true;
        provider.disconnect();
      }
    });

    provider.on("connection-error", () => {
      update({ connectionFailed: true });
    });

    return () => {
      gaveUp = true;
      clearTimeout(dialRetry);
      clearInterval(watchdog);
      window.removeEventListener("offline", onOffline);
      window.removeEventListener("online", onOnline);
      doc.off("update", onDocUpdate);
      leave();
      awareness.off("change", sendOwnChanges);
      // Says goodbye for this tab if the connection is still open. If it
      // is not, the server tells the others when the socket closes.
      provider.destroy();
      void saved.destroy();
    };
  }

  return {
    boardId,
    store,
    presence,
    getStatus: () => status,

    subscribeStatus(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    connect(host, grants) {
      let stopped = false;
      let closeOpened: (() => void) | null = null;
      let grantRetry: ReturnType<typeof setTimeout> | undefined;
      let lastGrant: { grant: TicketGrant; at: number } | null = null;
      // Told when a grant names someone other than the person the board was
      // opened as (the guest cookie was cleared, say).
      let onUser: ((user: PresenceUser) => void) | null = null;

      const refuse = () =>
        update({
          connected: false,
          synced: false,
          connectionFailed: true,
          refusal: "board-not-found",
        });

      /** A ticket from the web app, or the last one while it is fresh. */
      async function grant(): Promise<TicketGrant> {
        if (lastGrant && Date.now() - lastGrant.at < TICKET_REUSE_MS) {
          return lastGrant.grant;
        }
        const next = await grants();
        lastGrant = { grant: next, at: Date.now() };
        rememberAccess(boardId, next);
        onUser?.(next.user);
        return next;
      }

      function open(known: KnownAccess): void {
        if (stopped) return;
        closeOpened = openBoard(host, known, {
          grant,
          refuse,
          watchUser: (listener) => {
            onUser = listener;
          },
        });
      }

      const known = recallAccess(boardId);
      if (known) {
        open(known);
      } else {
        // A first visit: nothing can be shown or saved until the web app has
        // said which generation is current and who this browser is.
        let attempts = 0;
        const firstGrant = () => {
          grant().then(
            (first) => open({ generation: first.generation, user: first.user }),
            (error: unknown) => {
              if (stopped) return;
              if (error instanceof AccessRefusedError) return refuse();
              update({ connectionFailed: true });
              attempts += 1;
              grantRetry = setTimeout(
                firstGrant,
                Math.min(2 ** attempts * 500, MAX_GRANT_RETRY_MS),
              );
            },
          );
        };
        firstGrant();
      }

      return () => {
        stopped = true;
        clearTimeout(grantRetry);
        closeOpened?.();
        closeOpened = null;
        update({ connected: false, synced: false });
      };
    },
  };
}
