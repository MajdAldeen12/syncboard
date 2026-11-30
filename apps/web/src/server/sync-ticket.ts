import "server-only";
import { signTicket, type TicketGrant } from "@syncboard/core/ticket";
import type { BoardAccess } from "./board-access";
import { signingKey } from "./ticket-key";

/**
 * Signs a sync ticket for someone `requireBoardAccess` has let onto a board,
 * and wraps it with what the browser needs to know before it connects.
 */
export async function grantFor(access: BoardAccess): Promise<TicketGrant> {
  const ticket = await signTicket(
    {
      sub: access.user.id,
      board: access.boardId,
      gen: access.generation,
      role: access.role,
      name: access.user.name,
      color: access.user.color,
    },
    await signingKey(),
  );
  return {
    ticket,
    generation: access.generation,
    role: access.role,
    user: access.user,
  };
}
