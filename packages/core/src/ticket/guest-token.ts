import { SignJWT, jwtVerify } from "jose";
import { parseUser } from "../presence/parse";
import type { PresenceUser } from "../presence/types";
import { TICKET_ALGORITHM, type SigningKey, type VerifyingKey } from "./keys";

/**
 * Guest tokens: who someone who has not signed in is, kept in a cookie.
 *
 * The web app makes up a guest (an id, a name such as "Quiet Otter", a
 * colour) and signs it with the ticket key, so that the cookie cannot be
 * edited to become another guest or to pick a name. The audience differs
 * from a sync ticket's, so neither can stand in for the other.
 */

/** 400 days: the longest browsers keep a cookie. */
export const GUEST_TOKEN_LIFETIME_S = 400 * 24 * 60 * 60;

const ISSUER = "syncboard-web";
const GUEST_AUDIENCE = "syncboard-guest";
const MAX_TOKEN_LENGTH = 2_048;
const MS = 1_000;

export async function signGuestToken(
  guest: PresenceUser,
  signing: SigningKey,
  now: number = Date.now(),
): Promise<string> {
  const checked = parseUser(guest);
  if (checked === null) throw new Error("Refusing to sign an invalid guest.");

  const issuedAt = Math.floor(now / MS);
  return new SignJWT({ name: checked.name, color: checked.color })
    .setProtectedHeader({ alg: TICKET_ALGORITHM })
    .setSubject(checked.id)
    .setIssuer(ISSUER)
    .setAudience(GUEST_AUDIENCE)
    .setIssuedAt(issuedAt)
    .setExpirationTime(issuedAt + GUEST_TOKEN_LIFETIME_S)
    .sign(signing.key);
}

/** The guest a token was signed for, or null if it is not a valid guest token. */
export async function verifyGuestToken(
  token: string,
  verifying: VerifyingKey,
  now: number = Date.now(),
): Promise<PresenceUser | null> {
  if (
    typeof token !== "string" ||
    token.length === 0 ||
    token.length > MAX_TOKEN_LENGTH
  ) {
    return null;
  }
  try {
    const { payload } = await jwtVerify(token, verifying.key, {
      algorithms: [TICKET_ALGORITHM],
      issuer: ISSUER,
      audience: GUEST_AUDIENCE,
      currentDate: new Date(now),
      requiredClaims: ["exp", "sub"],
    });
    return parseUser({
      id: payload.sub,
      name: payload.name,
      color: payload.color,
    });
  } catch {
    return null;
  }
}
