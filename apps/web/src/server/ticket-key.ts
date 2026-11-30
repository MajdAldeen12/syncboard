import "server-only";
import { importSigningKey, type SigningKey } from "@syncboard/core/ticket";

let key: Promise<SigningKey> | null = null;

/**
 * The private key that signs sync tickets and guest cookies, from
 * SYNC_TICKET_PRIVATE_KEY. Imported once. A missing or unreadable key fails
 * every request that needs it, with an error that names the setting and
 * never its value.
 */
export function signingKey(): Promise<SigningKey> {
  if (key === null) {
    const importing = importSigningKey(process.env.SYNC_TICKET_PRIVATE_KEY);
    key = importing;
    // Not kept when it fails, so that every request reports the problem.
    importing.catch(() => {
      if (key === importing) key = null;
    });
  }
  return key;
}
