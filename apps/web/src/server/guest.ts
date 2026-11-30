import "server-only";
import { createGuest, type PresenceUser } from "@syncboard/core/presence";
import {
  GUEST_TOKEN_LIFETIME_S,
  signGuestToken,
  verifyGuestToken,
} from "@syncboard/core/ticket";
import { cookies, headers } from "next/headers";
import { signingKey } from "./ticket-key";

/** Holds the guest, signed, so that it cannot be edited into another one. */
export const GUEST_COOKIE = "syncboard_guest";

/** A number from 0 to 1 from the system's secure generator. */
function secureRandom(): number {
  return crypto.getRandomValues(new Uint32Array(1))[0]! / 2 ** 32;
}

function newGuest(): PresenceUser {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  const id = Array.from(bytes, (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return createGuest(secureRandom, `guest-${id}`);
}

/**
 * Who this browser is when nobody has signed in: a made-up name such as
 * "Quiet Otter" and a colour, kept in a signed cookie so that a return visit
 * is the same person. Made up on the first visit. The cookie is signed again
 * on every call, so it lasts 400 days from the last visit.
 *
 * Only for route handlers and server actions: it sets a cookie.
 */
export async function currentGuest(): Promise<PresenceUser> {
  const key = await signingKey();
  const jar = await cookies();
  const stored = jar.get(GUEST_COOKIE)?.value;
  const guest =
    (stored ? await verifyGuestToken(stored, key.verifying) : null) ??
    newGuest();

  // Behind HTTPS (a deployment) the cookie is only ever sent over HTTPS.
  const secure = (await headers()).get("x-forwarded-proto") === "https";
  jar.set(GUEST_COOKIE, await signGuestToken(guest, key), {
    httpOnly: true,
    sameSite: "lax",
    secure,
    path: "/",
    maxAge: GUEST_TOKEN_LIFETIME_S,
  });
  return guest;
}
