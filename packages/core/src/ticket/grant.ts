import { ROLES, type Role } from "../permissions";
import { parseUser } from "../presence/parse";
import type { PresenceUser } from "../presence/types";

/**
 * What the web app gives a browser that may join a board: a sync ticket,
 * and in plain form what the browser needs to know before it connects.
 * Only the ticket counts with the sync server; the rest is for the page.
 */
export interface TicketGrant {
  readonly ticket: string;
  /** The board's current document generation. Saved copies are kept per generation. */
  readonly generation: number;
  readonly role: Role;
  /** Who the others on the board will see. */
  readonly user: PresenceUser;
}

/** A grant from the web app, checked, or null if it is not one. */
export function parseTicketGrant(value: unknown): TicketGrant | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const { ticket, generation, role, user } = value as Record<string, unknown>;

  if (typeof ticket !== "string" || ticket === "") return null;
  if (
    typeof generation !== "number" ||
    !Number.isSafeInteger(generation) ||
    generation < 1
  ) {
    return null;
  }
  if (
    typeof role !== "string" ||
    !(ROLES as readonly string[]).includes(role)
  ) {
    return null;
  }
  const person = parseUser(user);
  if (person === null) return null;

  return { ticket, generation, role: role as Role, user: person };
}
