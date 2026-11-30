import { SignJWT, jwtVerify } from "jose";
import { ROLES, type Role } from "../permissions";
import { parseUser } from "../presence/parse";
import { TICKET_ALGORITHM, type SigningKey, type VerifyingKey } from "./keys";

/**
 * Sync tickets: what lets a browser onto a board on the sync server.
 *
 * The web app decides who may see a board and signs a ticket saying so,
 * valid for one board and one minute. The browser opens its WebSocket with
 * the ticket, and the sync server checks the signature with the public key
 * before the board's room is touched. A ticket is asked for again on every
 * reconnect, so the minute only has to cover opening one connection.
 */

/** How long a ticket is good for, in seconds. */
export const TICKET_LIFETIME_S = 60;

/** Allowance for the two servers' clocks disagreeing, in seconds. */
const CLOCK_TOLERANCE_S = 5;

const ISSUER = "syncboard-web";
/** Kept apart from the guest token's audience, so that one is never taken for the other. */
const TICKET_AUDIENCE = "syncboard-sync";

/** Longest ticket read at all. A real one is about 400 characters. */
const MAX_TICKET_LENGTH = 2_048;
/** Longest board name. Real ones are "demo", a uuid, or a test board's name. */
const MAX_BOARD_LENGTH = 128;

const MS = 1_000;

/** What a ticket says. */
export interface TicketClaims {
  /** Who: a user id, or a guest's id. */
  readonly sub: string;
  /** The board (the sync server's room name) the ticket is for. */
  readonly board: string;
  /** Which generation of the board's document the holder may join. */
  readonly gen: number;
  readonly role: Role;
  /** Shown to the others on the board. */
  readonly name: string;
  /** `#rrggbb`. */
  readonly color: string;
}

export type TicketRefusal =
  "malformed" | "bad-signature" | "expired" | "wrong-board";

export type TicketCheck =
  | {
      readonly ok: true;
      readonly claims: TicketClaims;
      /** Milliseconds since the epoch. */
      readonly expiresAt: number;
    }
  | { readonly ok: false; readonly reason: TicketRefusal };

function isRole(value: unknown): value is Role {
  return (
    typeof value === "string" && (ROLES as readonly string[]).includes(value)
  );
}

/**
 * The claims in `value`, checked and normalised as presence normalises a
 * person (name trimmed and cut, colour lower case), or null.
 */
export function parseTicketClaims(value: unknown): TicketClaims | null {
  if (typeof value !== "object" || value === null) return null;
  const { sub, board, gen, role, name, color } = value as Record<
    string,
    unknown
  >;

  const user = parseUser({ id: sub, name, color });
  if (user === null) return null;
  if (typeof board !== "string") return null;
  if (board.length === 0 || board.length > MAX_BOARD_LENGTH) return null;
  if (typeof gen !== "number" || !Number.isSafeInteger(gen) || gen < 1) {
    return null;
  }
  if (!isRole(role)) return null;

  return {
    sub: user.id,
    board,
    gen,
    role,
    name: user.name,
    color: user.color,
  };
}

/** Signs a ticket for `claims`, valid from `now` for a minute. */
export async function signTicket(
  claims: TicketClaims,
  signing: SigningKey,
  now: number = Date.now(),
): Promise<string> {
  const checked = parseTicketClaims(claims);
  if (checked === null) {
    throw new Error("Refusing to sign a ticket with invalid claims.");
  }

  const issuedAt = Math.floor(now / MS);
  return new SignJWT({ ...checked })
    .setProtectedHeader({ alg: TICKET_ALGORITHM })
    .setIssuer(ISSUER)
    .setAudience(TICKET_AUDIENCE)
    .setIssuedAt(issuedAt)
    .setExpirationTime(issuedAt + TICKET_LIFETIME_S)
    .sign(signing.key);
}

function refusalFor(error: unknown): TicketRefusal {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === "ERR_JWT_EXPIRED") return "expired";
  if (code === "ERR_JWS_SIGNATURE_VERIFICATION_FAILED") return "bad-signature";
  return "malformed";
}

/**
 * Checks a ticket for `board` at time `now`: the signature, that it is a
 * sync ticket, that it has not expired and was not issued in the future,
 * that it lasts no longer than a ticket may, that its claims make sense, and
 * that it is for this board.
 */
export async function verifyTicket(
  token: string,
  verifying: VerifyingKey,
  options: { readonly board: string; readonly now?: number },
): Promise<TicketCheck> {
  if (
    typeof token !== "string" ||
    token.length === 0 ||
    token.length > MAX_TICKET_LENGTH
  ) {
    return { ok: false, reason: "malformed" };
  }

  let payload: Record<string, unknown>;
  try {
    ({ payload } = await jwtVerify(token, verifying.key, {
      algorithms: [TICKET_ALGORITHM],
      issuer: ISSUER,
      audience: TICKET_AUDIENCE,
      currentDate: new Date(options.now ?? Date.now()),
      clockTolerance: CLOCK_TOLERANCE_S,
      // Also refuses a ticket issued in the future.
      maxTokenAge: TICKET_LIFETIME_S,
      requiredClaims: ["exp"],
    }));
  } catch (error) {
    return { ok: false, reason: refusalFor(error) };
  }

  const { iat, exp } = payload;
  if (typeof iat !== "number" || typeof exp !== "number") {
    return { ok: false, reason: "malformed" };
  }
  // Signed by the right key but made to last longer than tickets do.
  if (exp - iat > TICKET_LIFETIME_S) return { ok: false, reason: "malformed" };

  const claims = parseTicketClaims(payload);
  if (claims === null) return { ok: false, reason: "malformed" };
  if (claims.board !== options.board) {
    return { ok: false, reason: "wrong-board" };
  }

  return { ok: true, claims, expiresAt: exp * MS };
}
