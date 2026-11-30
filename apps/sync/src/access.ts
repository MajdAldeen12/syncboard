import type { Role } from "@syncboard/core/permissions";
import {
  importVerifyingKey,
  parseTicketClaims,
  verifyTicket,
  type TicketClaims,
  type VerifyingKey,
} from "@syncboard/core/ticket";

/**
 * Who may open a connection to a board, decided in the Worker before the
 * board's room (its Durable Object) is touched.
 *
 * A connection needs two things: to come from a page on an allowed origin,
 * and a ticket from the web app for this board, signed with the ticket key
 * and less than a minute old. The sync server holds only the public key and
 * makes no membership queries: the ticket is the whole answer.
 *
 * What the ticket says is handed to the room in a request header that only
 * this code sets. Whatever a client sent under that name is removed first.
 */

/** Carries the checked ticket claims from the Worker to the room. */
export const ACCESS_HEADER = "x-syncboard-access";

/** The query parameter the browser puts its ticket in. */
export const TICKET_PARAM = "ticket";

/** What the room knows about the person on a connection. */
export interface RoomAccess {
  readonly userId: string;
  readonly role: Role;
  readonly name: string;
  readonly color: string;
  /** The document generation the ticket was for. */
  readonly generation: number;
}

/** The origins pages may connect from, from a comma-separated setting. */
export function parseAllowedOrigins(setting: string | undefined): Set<string> {
  const origins = new Set<string>();
  for (const part of (setting ?? "").split(",")) {
    const origin = part.trim().replace(/\/+$/, "").toLowerCase();
    if (origin !== "") origins.add(origin);
  }
  return origins;
}

let cachedKey: { setting: string; key: Promise<VerifyingKey> } | null = null;

/** The public key, imported once per setting value. */
export function verifyingKeyFrom(
  setting: string | undefined,
): Promise<VerifyingKey> {
  const text = setting ?? "";
  if (cachedKey?.setting !== text) {
    cachedKey = { setting: text, key: importVerifyingKey(text) };
  }
  return cachedKey.key;
}

function refuse(status: number, message: string): Response {
  return new Response(message, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
}

export interface AdmitOptions {
  /** The room the connection is for. */
  readonly board: string;
  readonly allowedOrigins: ReadonlySet<string>;
  /** Null when the server has no usable key: then nobody gets in. */
  readonly verifying: VerifyingKey | null;
  readonly now?: number;
}

/**
 * Lets a WebSocket request through to the room, or answers it here.
 *
 * Returns the request to pass on, without the ticket in its URL (the URL is
 * kept with the connection) and with the checked claims in ACCESS_HEADER;
 * or a response refusing it: 403 for a page on another origin or a ticket
 * for another board, 401 for a missing, forged or expired ticket, 503 if
 * the server has no key.
 */
export async function admit(
  request: Request,
  options: AdmitOptions,
): Promise<Request | Response> {
  const origin = request.headers.get("origin")?.toLowerCase() ?? "";
  if (!options.allowedOrigins.has(origin)) {
    return refuse(403, "This page may not connect to the sync server.");
  }
  if (options.verifying === null) {
    return refuse(503, "The sync server cannot check tickets.");
  }

  const url = new URL(request.url);
  const ticket = url.searchParams.get(TICKET_PARAM);
  if (!ticket) return refuse(401, "A ticket is needed.");

  const check = await verifyTicket(ticket, options.verifying, {
    board: options.board,
    now: options.now,
  });
  if (!check.ok) {
    return check.reason === "wrong-board"
      ? refuse(403, "The ticket is for another board.")
      : refuse(401, "The ticket is not valid.");
  }

  url.searchParams.delete(TICKET_PARAM);
  const admitted = new Request(url, request);
  // Replaces anything a client sent under the same name.
  admitted.headers.set(ACCESS_HEADER, JSON.stringify(check.claims));
  return admitted;
}

/** What the Worker said about a connection, or null if it said nothing usable. */
export function accessFromHeader(value: string | null): RoomAccess | null {
  if (value === null) return null;
  let claims: TicketClaims | null;
  try {
    claims = parseTicketClaims(JSON.parse(value));
  } catch {
    return null;
  }
  if (claims === null) return null;
  return {
    userId: claims.sub,
    role: claims.role,
    name: claims.name,
    color: claims.color,
    generation: claims.gen,
  };
}

/** Reads back access stored with a connection. Null if nothing usable was. */
export function readAccess(value: unknown): RoomAccess | null {
  if (typeof value !== "object" || value === null) return null;
  const { userId, role, name, color, generation } = value as Record<
    string,
    unknown
  >;
  const claims = parseTicketClaims({
    sub: userId,
    board: "-",
    gen: generation,
    role,
    name,
    color,
  });
  return claims === null
    ? null
    : {
        userId: claims.sub,
        role: claims.role,
        name: claims.name,
        color: claims.color,
        generation: claims.gen,
      };
}

/** Whether the person may change the document. Viewers may only look. */
export function mayEdit(access: RoomAccess | null): boolean {
  return access?.role === "owner" || access?.role === "editor";
}

/**
 * How long one connection may stay open. A ticket is checked only when a
 * connection opens; closing it after this long makes the browser fetch a
 * new ticket, so a changed role or a removed member is noticed within this
 * time even if nobody tells the room.
 */
export const MAX_CONNECTION_MS = 30 * 60 * 1_000;

/** Whether a connection opened at `since` has been open too long at `now`. */
export function connectionExpired(
  since: number,
  now: number,
  limitMs: number = MAX_CONNECTION_MS,
): boolean {
  return !(now - since < limitMs);
}

/**
 * How long connections may stay open on this server. Always thirty minutes,
 * except that a server with test boards switched on may be given a shorter
 * time, so that a test can see a connection closed without waiting.
 */
export function connectionLimitMs(settings: {
  readonly allowTestBoards: boolean;
  readonly testLimit: unknown;
}): number {
  if (!settings.allowTestBoards) return MAX_CONNECTION_MS;
  const limit = Number(settings.testLimit);
  return Number.isFinite(limit) && limit > 0 ? limit : MAX_CONNECTION_MS;
}
