import "server-only";
import { can, type Action, type Role } from "@syncboard/core/permissions";
import type { PresenceUser } from "@syncboard/core/presence";
import { isGuestBoard } from "@/lib/sync-config";
import { currentGuest } from "./guest";

/**
 * The demo board's document generation. Fixed until the demo board can be
 * reset; then it is read from `boards.doc_generation`.
 */
const DEMO_GENERATION = 1;

/**
 * The person may not do this on this board, or the board does not exist.
 * The two are not told apart: answered with 404 either way, so that nobody
 * learns which boards exist by asking.
 */
export class BoardNotFoundError extends Error {
  constructor(readonly boardId: string) {
    super(`Board ${boardId} not found.`);
    this.name = "BoardNotFoundError";
  }
}

/** What someone may do on a board, and who they are there. */
export interface BoardAccess {
  readonly boardId: string;
  readonly role: Role;
  readonly user: PresenceUser;
  /** The board's current document generation. */
  readonly generation: number;
}

/**
 * The first call in every server action and route handler that touches a
 * board: who is asking, what their role on the board is, and whether that
 * role may perform `action` (see packages/core/src/permissions). Throws
 * BoardNotFoundError otherwise.
 *
 * Anyone may edit the demo board, as a guest. Other boards arrive with
 * sign-in.
 */
export async function requireBoardAccess(
  boardId: string,
  action: Action,
): Promise<BoardAccess> {
  if (!isGuestBoard(boardId)) throw new BoardNotFoundError(boardId);

  // Guests may read and edit the demo board, and do nothing else with it.
  const role: Role = "editor";
  if (!can(role, action)) throw new BoardNotFoundError(boardId);

  return {
    boardId,
    role,
    user: await currentGuest(),
    generation: DEMO_GENERATION,
  };
}
