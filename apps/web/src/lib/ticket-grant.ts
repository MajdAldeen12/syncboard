import { parseTicketGrant, type TicketGrant } from "@syncboard/core/ticket";

export type { TicketGrant };

/** The web app will not let this browser onto the board, or it does not exist. */
export class AccessRefusedError extends Error {
  constructor(readonly boardId: string) {
    super(`No access to board ${boardId}.`);
    this.name = "AccessRefusedError";
  }
}

/** Asks the web app for a ticket and what goes with it. Called before every connection. */
export type GrantSource = () => Promise<TicketGrant>;

/**
 * A ticket for the demo board (or a test board in the browser tests' build),
 * as a guest. Throws AccessRefusedError when the web app says no, and any
 * other error when it could not be asked.
 */
export async function fetchGuestGrant(boardId: string): Promise<TicketGrant> {
  const response = await fetch("/api/demo/ticket", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ board: boardId }),
    cache: "no-store",
  });
  if (response.status === 403 || response.status === 404) {
    throw new AccessRefusedError(boardId);
  }
  if (!response.ok) {
    throw new Error(
      `The ticket request failed with status ${response.status}.`,
    );
  }
  const grant = parseTicketGrant(await response.json());
  if (grant === null) throw new Error("The ticket response made no sense.");
  return grant;
}
